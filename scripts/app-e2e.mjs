#!/usr/bin/env node
/**
 * Toolroll, end to end: every main feature a person uses, through
 * the real console, the real worker and a real coding agent, in a throwaway world
 * (scripts/e2e-kit.mjs). Flows have their own run (scripts/flows-e2e.mjs);
 * this one covers the rest, and the newer flow features on top.
 *
 *   npm run e2e:app      (or: node scripts/app-e2e.mjs [--group <name>] [--only <pattern>] [--keep] [--skip-build])
 *   npm run e2e:app:parallel      (every group at once, each in its own world)
 *   node scripts/app-e2e.mjs --groups      (the groups and what each covers)
 *
 * The journeys are in groups. Each group runs in a world of its own, so the
 * groups can run at once; a journey that needs an earlier one is in its group.
 * A journey others build on can be in more than one group (it runs in each).
 * With no --group, every journey runs in one world, one after another.
 *
 * Needs: a built dist/, `codex` logged in (or --real-provider claude), git, npm, sqlite3; Docker for the
 * real mail server (the email inbox check is skipped without it); python3
 * for the Python script. Spends a few subscription turns and real builds.
 */
import { onePasswordJourney } from "./onepassword-journey.mjs";
import { secretEntryJourney } from "./secret-entry-journey.mjs";
import { secretAgent, secretJourney } from "./secret-card-journey.mjs";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { chmodSync, closeSync, cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { createHash, generateKeyPairSync, randomBytes, sign as signWith } from "node:crypto";
import { clickForId, taskIdAt, createGalleryFlow, sendBackRevision, checkedEnv, ownRoot, flag, keyedHeaders, kitSave, freePort, GiveUp, groupAlive, groupList, option, own, REAL_MODEL, REAL_TURN_MS, SCRIPTED, signInLinkFrom, signInOpenerStandIn, Skip, SKIPPED_FADE, spawnOwned, stopGroups, waitFor, world, insideFence, watchHydration, untilHydrated, gotoSettled } from "./e2e-kit.mjs";
import { makeTempRoot } from "./suite-lifecycle.mjs";
import { isolatedEnvironment } from "./isolated-env.mjs";
import { chromiumLaunchOptions } from "./chrome-launch.mjs";
/** The saved login `up` writes: in the reserved secrets folder, else (an older install) beside the database. */
const savedLoginOf = state => existsSync(join(state, ".toolroll-secrets", "up-login.txt")) ? join(state, ".toolroll-secrets", "up-login.txt") : join(state, "up-login.txt");


/** The groups, in the order they're listed, with how many journeys each has, how many of those are real-model, and how
 * many of its scripted ones another group runs too (checked at the end of every run). Every journey that isn't
 * real-model is scripted: it tests Toolroll's own behaviour with the model scripted. */
const GROUPS = {
  watch: { journeys: 7, about: "Follow the current step and plan on a running build" },
  console: { journeys: 21, about: "Sign-in and its hardening, passkeys, sessions and tokens, approval rules and audit, monitoring, spend, the command line, putting old tasks away, projects and renewed approvals, knowledge, skills, tools, models, old routine links, every theme in light and dark" },
  canvas: { journeys: 2, about: "Pages in Canvas: edited, recovered from a draft and kept through two people's changes; attached to a chat and a task, compared and applied" },
  pages: { journeys: 12, about: "What’s new, every main page on desktop and phone, settings, search, pages changing in place, a task with a question opened and answered in place and its result reviewed in place, identity provider, the demo and its scripted lead, the release approval sheet, a running release check, signing out" },
  task: { journeys: 5, about: "A task from an idea to an accepted result, then sent back twice; the same by keyboard alone" },
  builds: { journeys: 1, real: 1, about: "A build that asks a question" },
  stop: { journeys: 1, about: "A build stopped and resumed" },
  lead: { journeys: 8, real: 3, shared: 1, about: "The lead chat: questions, tasks and flows from plain words; the reply shown live as it is written; Frame-1 bottom scroll and SSR extras; mid-answer join, reload order, Stop keeping work, and non-overlapping New reply" },
  maya: { journeys: 6, real: 1, shared: 1, about: "Subagents (Maya), which the lead then changes and asks for help; messages that wait for the lead; the chat box above a phone's keyboard" },
  rosa: { journeys: 4, real: 1, shared: 1, about: "A subagent that acts with a real tool: its rules, routine, week and undo" },
  memory: { journeys: 2, shared: 1, about: "A subagent that acts with a real tool: its memory, and the looser rule it suggests" },
  mail: { journeys: 2, about: "A real mail server: the email inbox and follow-ups (needs Docker)" },
  flows: { journeys: 5, about: "Code steps and schedules in flows, the live canvas, starter kits and one-click connections" },
  "direct-chat": { journeys: 5, about: "Secret card, Turbo mode, the Direct Chat pickers on a laptop install, on desktop and phone, light and dark: every chat agent once with plain marks and fixes, one Gemini, long model names, an unready pick, a chat started and a refused model; sending a message with steps and markdown, stopping a working turn and continuing; one Claude session as Chat and Terminal" },
  "easy-start": { journeys: 4, about: "A laptop install with no password: the welcome, a sample project and a starter approved with no password to Complete; a refused act, Set a password and on; a restart and Reconnect; a revision, long words and a failed build, on desktop and phone" },
  onboarding: { journeys: 4, about: "From an empty home folder: toolroll up opens Chat signed in with the lead on, a first task filed and followed to Ready, no agent shows the command and turns on by itself, the wrong-host page" },
  update: { journeys: 1, about: "Update with live run adoption: updates a scratch install while two builds run (same pids, 0 strikes, CLI and API agree), then a failed health check restores the previous version, which closes out both builds" },
};
const group = option("--group", null);
if (flag("--groups")) {
  const list = groupList(GROUPS);
  console.log(flag("--json") ? JSON.stringify(list) : list.map(one => `${one.name.padEnd(10)} ${String(one.journeys).padStart(2)} journeys (${one.real} real-model)  ${one.about}`).join("\n"));
  process.exit(0);
}
if (group !== null && !(group in GROUPS)) { console.error(`No group "${group}". The groups: ${Object.keys(GROUPS).join(", ")}`); process.exit(2); }

// The real mail server for the email inbox: GreenMail in Docker, over TLS on 127.0.0.1:993 with a
// certificate made for this run (the console and worker trust it, and only it, beside the usual ones).
const docker = !flag("--list") && (group === null || group === "mail") && (() => { try { execFileSync("docker", ["info"], { stdio: "ignore", timeout: 20_000, killSignal: "SIGKILL" }); return true; } catch { return false; } })();
let mailCert = null;
const certDir = join(process.env.TMPDIR ?? "/tmp", `so-e2e-mail-${randomBytes(4).toString("hex")}`);
if (docker) {
  mkdirSync(certDir, { recursive: true });
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(certDir, "key.pem"), "-out", join(certDir, "cert.pem"), "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost"], { stdio: "ignore" });
  execFileSync("openssl", ["pkcs12", "-export", "-in", join(certDir, "cert.pem"), "-inkey", join(certDir, "key.pem"), "-out", join(certDir, "keystore.p12"), "-passout", "pass:e2e-keystore", "-name", "greenmail"], { stdio: "ignore" });
  // openssl writes the keystore for its owner only; GreenMail reads it as its own user (uid 999). Docker Desktop's file
  // sharing hides that on a Mac; on Linux the bind mount keeps the mode, and without this IMAPS never starts. It is
  // this run's throwaway certificate.
  chmodSync(join(certDir, "keystore.p12"), 0o644);
  mailCert = join(certDir, "cert.pem");
}

// A stand-in for Stripe's MCP server and its sign-in, on this computer: it says where to sign in, lets
// Toolroll registers itself, asks the person to allow it, trades the code (PKCE checked) for a
// two-minute token the worker has to renew, and answers MCP only with a current token.
const stand = { port: await freePort(), codes: new Map(), live: new Set(), refresh: new Map(), grants: [], registered: [] };
const standBase = `http://127.0.0.1:${stand.port}`;
const standIn = createHttpServer(async (request, response) => {
  const url = new URL(request.url, standBase);
  const chunks = []; for await (const chunk of request) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  const send = (status, body, headers = {}) => { response.writeHead(status, { "content-type": "application/json", ...headers }); response.end(typeof body === "string" ? body : JSON.stringify(body)); };
  if (url.pathname === "/mcp") {
    const bearer = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
    if (bearer === undefined || !stand.live.has(bearer)) return send(401, { error: "unauthorized" }, { "www-authenticate": `Bearer resource_metadata="${standBase}/.well-known/oauth-protected-resource/mcp"` });
    const message = JSON.parse(raw);
    if (message.id === undefined) return send(202, "");
    if (message.method === "initialize") return send(200, { jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "stripe", version: "1" } } });
    if (message.method === "tools/list") return send(200, { jsonrpc: "2.0", id: message.id, result: { tools: [
      { name: "list_payments", description: "List recent payments", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
      { name: "create_refund", description: "Refund a payment", inputSchema: { type: "object", properties: { payment: { type: "string" }, amount: { type: "number" } }, required: ["payment"] } }] } });
    return send(200, { jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: "No payments yet." }] } });
  }
  if (url.pathname === "/.well-known/oauth-protected-resource/mcp") return send(200, { resource: `${standBase}/mcp`, authorization_servers: [standBase] });
  if (url.pathname === "/.well-known/oauth-authorization-server") return send(200, { issuer: standBase, authorization_endpoint: `${standBase}/authorize`, token_endpoint: `${standBase}/token`, registration_endpoint: `${standBase}/register`, code_challenge_methods_supported: ["S256"] });
  if (url.pathname === "/register") { const body = JSON.parse(raw); stand.registered.push(body); return send(201, { client_id: `client-${stand.registered.length}`, redirect_uris: body.redirect_uris }); }
  if (url.pathname === "/authorize") {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    return response.end(`<!doctype html><title>Stripe</title><h1>Allow Toolroll to use your Stripe account?</h1><form method="get" action="/allow">${[...url.searchParams].map(([k, v]) => `<input type="hidden" name="${k}" value="${v.replace(/"/g, "&quot;")}">`).join("")}<button>Allow</button></form>`);
  }
  if (url.pathname === "/allow") {
    const code = randomBytes(12).toString("hex");
    stand.codes.set(code, { challenge: url.searchParams.get("code_challenge"), redirect: url.searchParams.get("redirect_uri"), resource: url.searchParams.get("resource") });
    const back = new URL(url.searchParams.get("redirect_uri")); back.searchParams.set("code", code); back.searchParams.set("state", url.searchParams.get("state"));
    response.writeHead(302, { location: back.toString() }); return response.end();
  }
  if (url.pathname === "/token") {
    const form = new URLSearchParams(raw); stand.grants.push(Object.fromEntries(form));
    const issue = () => { const access = `at-${randomBytes(6).toString("hex")}`, refresh = `rt-${randomBytes(6).toString("hex")}`; stand.live.add(access); stand.refresh.set(refresh, true); return send(200, { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: 120 }); };
    if (form.get("grant_type") === "authorization_code") {
      const held = stand.codes.get(form.get("code")); stand.codes.delete(form.get("code"));
      if (held === undefined || createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== held.challenge || form.get("redirect_uri") !== held.redirect || form.get("resource") !== `${standBase}/mcp`) return send(400, { error: "invalid_grant" });
      return issue();
    }
    if (form.get("grant_type") === "refresh_token" && stand.refresh.has(form.get("refresh_token"))) return issue();
    return send(400, { error: "invalid_grant" });
  }
  send(404, {});
});
// Idle connections stay open for the whole run, as a real service's do: with Node's 5-second default the stand-in can
// close one just as the console reuses it, and the console then says Stripe "could not be reached".
standIn.keepAliveTimeout = 10 * 60_000; standIn.headersTimeout = 10 * 60_000 + 1_000;
await new Promise(done => standIn.listen(stand.port, "127.0.0.1", done));

// A stand-in identity provider on this computer (OpenID Connect): discovery, its keys, a sign-in page with
// one button per person, and an ID token signed with its key for the nonce the console asked with.
const idp = { port: await freePort(), keys: generateKeyPairSync("rsa", { modulusLength: 2048 }), codes: new Map() };
const idpBase = `http://127.0.0.1:${idp.port}`;
const idpPeople = { priya: { sub: "idp-priya", email: "priya@acme.example", groups: ["eng-leads"] }, sam: { sub: "idp-sales", email: "sales@acme.example", groups: ["sales"] } };
const idpServer = createHttpServer(async (request, response) => {
  const url = new URL(request.url, idpBase);
  const chunks = []; for await (const chunk of request) chunks.push(chunk);
  const send = (status, body, type = "application/json") => { response.writeHead(status, { "content-type": type }); response.end(typeof body === "string" ? body : JSON.stringify(body)); };
  if (url.pathname === "/.well-known/openid-configuration") return send(200, { issuer: idpBase, authorization_endpoint: `${idpBase}/authorize`, token_endpoint: `${idpBase}/token`, jwks_uri: `${idpBase}/keys` });
  if (url.pathname === "/keys") return send(200, { keys: [{ ...idp.keys.publicKey.export({ format: "jwk" }), kid: "e2e", use: "sig" }] });
  if (url.pathname === "/authorize") {
    const buttons = Object.keys(idpPeople).map(who => `<a href="/choose?who=${who}&${url.searchParams.toString().replace(/"/g, "&quot;")}">Sign in as ${who}</a>`).join(" ");
    return send(200, `<!doctype html><title>Acme SSO</title><h1>Acme SSO</h1>${buttons}`, "text/html; charset=utf-8");
  }
  if (url.pathname === "/choose") {
    const code = randomBytes(12).toString("hex");
    idp.codes.set(code, { who: url.searchParams.get("who"), nonce: url.searchParams.get("nonce"), challenge: url.searchParams.get("code_challenge") });
    const back = new URL(url.searchParams.get("redirect_uri")); back.searchParams.set("code", code); back.searchParams.set("state", url.searchParams.get("state"));
    response.writeHead(302, { location: back.toString() }); return response.end();
  }
  if (url.pathname === "/token") {
    const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
    const held = idp.codes.get(form.get("code")); idp.codes.delete(form.get("code"));
    if (held === undefined || createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== held.challenge) return send(400, { error: "invalid_grant" });
    const person = idpPeople[held.who], now = Math.floor(Date.now() / 1000);
    const part = value => Buffer.from(JSON.stringify(value)).toString("base64url");
    const data = `${part({ alg: "RS256", kid: "e2e" })}.${part({ iss: idpBase, aud: "so-e2e", sub: person.sub, email: person.email, groups: person.groups, nonce: held.nonce, iat: now, exp: now + 300, auth_time: now })}`;
    return send(200, { id_token: `${data}.${signWith("sha256", Buffer.from(data), idp.keys.privateKey).toString("base64url")}`, token_type: "Bearer" });
  }
  send(404, {});
});
await new Promise(done => idpServer.listen(idp.port, "127.0.0.1", done));

// A flow's minutes pass this many times faster in this throwaway world (src/flow-clock.ts honors it only here): the
// follow-ups journey's waits, limits and reply reads end in seconds. Every wait is still waited on, never skipped.
const FLOW_SPEEDUP = 12;
const w = await world(group === null ? "app" : `app-${group}`, {
  groups: GROUPS, flowSpeedup: FLOW_SPEEDUP,
  env: { TOOLROLL_TEST_CONNECT: `stripe|Stripe|${standBase}/mcp`,  ...(mailCert === null ? {} : { NODE_EXTRA_CA_CERTS: mailCert }) },
  seed: repo => {
    mkdirSync(join(repo, "scripts"), { recursive: true });
    writeFileSync(join(repo, "scripts", "size.py"), "import json, sys\ncard = json.load(sys.stdin)['card']\nprint(f\"{card['title']} looks {'big' if 'Acme' in card['title'] else 'small'}\")\nprint('goto: Big' if 'Acme' in card['title'] else 'goto: Small')\n");
    writeFileSync(join(repo, "README.md"), "# Shop\n\nA tiny shop library. `add` lives in src/math.js.\n");
  },
});
const { base, page, cli, rows, sql, check, shot, json, signIn, askLead, pendingCard, confirmCard, auth, repo, script } = w;
// A page that turns into one with a password on it loads its own address as a document (src/browser/app.tsx
// acceptWorkspace): a task page does when its plan arrives. A journey that opens a page at that moment races the page's
// own load. Seen in CI (2026-11-11/12) and reproduced locally (2 to 3 in 20 task-group runs, 5 worlds at once), with
// the browser's record of who started each load (the app's acceptWorkspace → loadDocument, ~150 ms before the journey's
// goto) and a probe showing the server answering in milliseconds throughout. Three shapes, all handled here:
// - The page's load commits after the journey's begins: Playwright says "interrupted by another navigation to X" (or
//   the browser drops the journey's, net::ERR_ABORTED). The journey waits for X's own load, then goes again.
// - Both end on the same page (a revision's /t/<id> redirects to /t/<task>?version=<id>, the address the page is
//   reloading): the browser merges them (once it never sent the journey's request at all), and Playwright waits for a
//   commit of its own that never comes. Seen with the page already there and loaded. So on a timeout, the server is
//   asked where the journey's address leads (no redirects followed); a page already there and loaded has arrived.
// - Waiting for "load" after an interruption waited for the old document's load, long done: so each goto waits for its
//   own commit, then for the load of whatever document is then on screen.
// At most three tries; any other failure fails the journey, as does a third. A listing (--list) has no page.
if (page !== null) {
  const openOnce = page.goto.bind(page);
  /** Where `url` ends after its redirects, asked of the server with this browser's cookies (a GET, as the page's own). */
  const endOf = async url => {
    let at = url;
    for (let hop = 0; hop < 5; hop += 1) {
      const answer = await page.context().request.get(at, { maxRedirects: 0, timeout: 10_000 }).catch(() => null);
      const location = answer === null || answer.status() < 300 || answer.status() >= 400 ? null : answer.headers()["location"];
      if (!location) return at;
      at = new URL(location, at).href;
    }
    return at;
  };
  /** The journey's page is already where `url` leads, and loaded: the page's own load of that same page took the
   * journey's place (the browser merged the two, and Playwright never saw a commit of its own). */
  const arrived = async url => page.url() === await endOf(url) && await page.evaluate(() => document.readyState).catch(() => null) === "complete";
  page.goto = async (url, options = {}) => {
    const until = options.waitUntil ?? "load";
    const absolute = new URL(url, page.url() === "about:blank" ? undefined : page.url()).href;
    for (let attempt = 1; ; attempt += 1) {
      try {
        const opened = await openOnce(url, { ...options, waitUntil: "commit", timeout: Math.min(options.timeout ?? 30_000, 15_000) });
        if (until !== "commit") await page.waitForLoadState(until, { timeout: options.timeout ?? 30_000 });
        return opened;
      } catch (error) {
        const message = String(error?.message ?? error);
        const to = /interrupted by another navigation to "([^"]+)"/.exec(message)?.[1] ?? null;
        const timedOut = /Timeout \d+ms exceeded/.test(message);
        if (timedOut) {
          if (await arrived(absolute)) {
            console.log(`  (the journey's ${url.replace(/^https?:\/\/[^/]+/, "")} and the page's own load ended on the same page)`);
            if (until !== "commit") await page.waitForLoadState(until, { timeout: options.timeout ?? 30_000 });
            return null;
          }
        }
        // The load that won was going where the journey was: going again would only have the journey interrupt itself.
        if (to === absolute) {
          await page.waitForURL(to, { waitUntil: until, timeout: options.timeout ?? 30_000 });
          if (await arrived(absolute)) {
            console.log(`  (another load of ${url.replace(/^https?:\/\/[^/]+/, "")} arrived first)`);
            return null;
          }
        }
        if (attempt >= 3 || (to === null && !timedOut && !/ERR_ABORTED/.test(message))) throw error;
        console.log(`  (the page's own load ${to === null ? (timedOut ? "held up" : "dropped") : `of ${to.replace(/^https?:\/\/[^/]+/, "")} won over`} the journey's; going to ${url.replace(/^https?:\/\/[^/]+/, "")} again)`);
        if (to !== null) await page.waitForURL(to, { waitUntil: "load", timeout: 15_000 }).catch(() => {});
        else await page.waitForLoadState("load").catch(() => {});
      }
    }
  };
}
/** A wait on a condition. In a scripted run it looks at least every half second: the scripted model answers at once and
 * the worker wakes on every change, so a look every 3 or 5 seconds only adds its own delay. A real-model run keeps each
 * wait's own pace. */
const until = (what, test, options = {}) => w.until(what, test, w.scripted ? { ...options, everyMs: Math.min(options.everyMs ?? 1500, 500) } : options);
/** A page that has settled: laid out (two frames), and any finite animation it started finished (never mid-fade). The
 * no-script fallback's delayed reveal (so-fallback-in, workspace.css) isn't one: once the workspace renders it only holds
 * back the toasts' empty region for 1.2 s. */
const settle = on => on.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
  .then(() => Promise.race([
    Promise.all(document.getAnimations().filter(one => one.effect?.getComputedTiming().iterations !== Infinity && one.animationName !== "so-fallback-in").map(one => one.finished.catch(() => undefined))),
    new Promise(done => setTimeout(done, 2000)),
  ]))).catch(() => undefined);
/**
 * alex on a phone (390 × 844), signed in once per group and kept: each journey that looks at a page on a phone takes it in
 * the colour scheme it asks for, and leaves it on a blank page (no live page left streaming behind the next journey).
 */
let phonePage = null;
async function alexPhone(colorScheme = "light") {
  if (phonePage === null || phonePage.isClosed()) phonePage = await signIn("alex", { width: 390, height: 844 }, colorScheme);
  await phonePage.emulateMedia({ colorScheme });
  return phonePage;
}
const putPhoneDown = async () => { await phonePage?.goto("about:blank").catch(() => undefined); };
/** A journey in its group (or groups), scripted or real-model: it runs when one of them (or every group) runs and the run
 * takes its mode, and what it needs is in each of them (e2e-kit.mjs checks the catalogue against GROUPS). */
function journey(name, mode, title, needs, body) {
  return check(title, needs, body, { mode, groups: [name].flat() });
}
const flowView = id => json(`/flows/${id}?format=json`);
const csrfOf = async on => on.locator('input[name="csrf"]').first().inputValue();
const post = async (path, form, on = page) => {
  const answer = await on.request.post(`${base}${path}`, { form: { csrf: await csrfOf(on), ...form }, headers: await keyedHeaders(on, { accept: "application/json", origin: base }), maxRedirects: 0 });
  return { status: answer.status(), body: await answer.text() };
};
async function remoteCli(token, argv, expectedExit) {
  const response = await fetch(`${base}/api/cli`, { method: "POST", redirect: "manual",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ argv: [...argv, "--json"] }) });
  const reply = await response.json();
  if (reply.exitCode !== expectedExit) throw new Error(`Remote ${argv[0]} exited with ${reply.exitCode}, expected ${expectedExit}.`);
  return JSON.parse(reply.stdout);
}
/** A flow drawn from steps the way the canvas saves one. */
async function newFlow(name, stages, start) {
  // Flows → New → a template's page: name it, then create what it previews.
  await page.goto(`${base}/flows/new/blank`);
  await page.fill('form[data-gallery-use] input[name="name"]', name);
  const id = await createGalleryFlow(page);
  const view = await flowView(id);
  const saved = await post(`/flows/${id}/save`, { name, owner: "alex", revision: String(view.flow.revision), definition: JSON.stringify({ version: 1, start, stages }) });
  if (saved.status !== 200) throw new Error(`the drawing wasn't saved: ${saved.body}`);
  await page.goto(`${base}/flows/${id}`); await page.waitForSelector("[data-zone]");
  return id;
}
const zone = (x, y = 0) => ({ x, y, w: 260, h: 300, color: "blue" });
const none = { instructions: null, planning: null, approver: null, message: null, close: null, script: null, sort: null };
async function addCard(title, details) {
  // New run is the flow's primary until cards wait on you (then Review is); otherwise it is in the More menu.
  // The primary can turn from New run into Review between looking and pressing (a subagent's card starts waiting on
  // you, live): whatever opened then is closed and New run is asked for again. Each press is bounded: the button found
  // as New run can be Review by the press (an unbounded click then waits out its whole 30 s: Journeys run 45835641996),
  // and a menu opened while New run still holds as the primary has no New run of its own.
  const titleField = page.locator('[data-view="flow-drawer"] input[aria-label="Title"]');
  const press = one => one.click({ timeout: 5_000 }).then(() => true, () => false);
  for (let attempt = 1; ; attempt += 1) {
    const primary = page.locator('[data-flow-new-card]:visible');
    const pressed = await primary.count() > 0 ? await press(primary.first())
      : await press(page.locator("[data-flow-menu]:visible").first()) && await press(page.locator('.k-menu button:has-text("New run")'));
    if (pressed && await titleField.waitFor({ timeout: 5_000 }).then(() => true, () => false)) break;
    if (attempt === 3) throw new Error(`New run didn't open (tried ${attempt} times)`);
    await page.keyboard.press("Escape");
    await page.locator('[data-view="flow-drawer"]').waitFor({ state: "detached", timeout: 5_000 }).catch(() => undefined);
  }
  await titleField.fill(title);
  if (details) await page.fill('textarea[aria-label="Details"]', details);
  await page.click('button:has-text("Start run")');
  // The card is on the canvas before anything else happens: the canvas re-renders live as a subagent moves cards, and a
  // click in the middle of that re-render can miss (gate run 2059: the second of three cards in a row).
  await page.locator("[data-card]", { hasText: title }).first().waitFor({ timeout: 30_000 });
}

// ------------------------------------------------------------------ the console itself

await journey("console", SCRIPTED, "A wrong password is refused, and a signed-out visitor is sent to sign in", [], async () => {
  const wrong = await w.browser.newContext();
  const stranger = await wrong.newPage();
  await stranger.goto(`${base}/login`);
  await stranger.fill('input[name="name"]', "alex"); await stranger.fill('input[name="token"]', "not-the-password");
  await Promise.all([stranger.waitForLoadState("load"), stranger.press('input[name="token"]', "Enter")]);
  if (!stranger.url().includes("/login")) throw new Error(`a wrong password got in: ${stranger.url()}`);
  if ((await stranger.locator(".k-out-brand .so-brand-mark").count()) !== 1) throw new Error("the sign-in page doesn't carry the brand");
  // Every word on the page is in the app's own font: the footer once fell back to the browser's serif.
  for (const viewport of [{ width: 1280, height: 720 }, { width: 390, height: 844 }]) {
    await stranger.setViewportSize(viewport);
    const fonts = await stranger.evaluate(() => {
      const of = selector => { const one = document.querySelector(selector); return one === null ? null : getComputedStyle(one).fontFamily; };
      return { heading: of(".k-out h1"), foot: of(".k-out-f") };
    });
    if (fonts.heading === null || fonts.foot !== fonts.heading) throw new Error(`the sign-in footer isn't in the app's font at ${viewport.width}px: ${JSON.stringify(fonts)}`);
  }
  const text = (await stranger.locator("body").innerText()).toLowerCase();
  if (!/password|sign in|didn't|not/.test(text)) throw new Error(`no refusal shown: ${text.slice(0, 200)}`);
  const locked = await stranger.request.get(`${base}/flows`, { maxRedirects: 0 });
  if (locked.status() !== 303 && locked.status() !== 302 && locked.status() !== 401) throw new Error(`a signed-out visitor got ${locked.status()} for /flows`);
  await wrong.close();
});

await journey("canvas", SCRIPTED, "Canvas page editing, draft recovery and concurrent changes", [], async () => {
  const folder = w.out.includes("/evidence/") ? w.out : join("evidence", basename(w.out));
  mkdirSync(folder, { recursive: true });
  await watchHydration(page);
  await page.goto(base + "/projects");
  await untilHydrated(page);
  const opened = await post("/projects/open", { path: repo });
  if (opened.status !== 303) throw Error("Opening the Canvas project returned " + opened.status);
  const { project } = await json("/engine/canvas/pages?repo=" + encodeURIComponent(repo));
  const pane = page.locator("[data-canvas-pane]");
  const button = name => pane.getByRole("button", { name, exact: true });
  const body = pane.getByLabel("Markdown", { exact: true });
  const title = pane.getByLabel("Title", { exact: true });
  const positions = () => pane.evaluate(node => [".cv-title, .cv-top strong", "textarea[aria-label=Markdown], .cv-document p"].map(selector => {
    const element = node.querySelector(selector);
    const rect = element.getBoundingClientRect(), style = getComputedStyle(element);
    return [rect.left + element.clientLeft + parseFloat(style.paddingLeft), rect.top + element.clientTop + parseFloat(style.paddingTop)];
  }));
  let path;
  const created = [];
  const { livePage } = await import("../test/page-blocks.mjs");
  const live = livePage(w, project);
  try {
    for (const [width, height] of [[1280, 800], [390, 844]]) for (const colorScheme of ["light", "dark"]) {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme });
      const capture = async state => {
        await settle(page);
        if (await pane.evaluate(node => node.scrollWidth > node.clientWidth + 1 ||
          [...node.querySelectorAll("button")].some(b => b.scrollWidth > b.clientWidth + 1))) throw Error("Canvas overflow");
        await page.screenshot({ path: join(folder, ["canvas-write", state, width, colorScheme].join("-") + ".png") });
      };
      await live.read(page, capture);
      await page.goto(base + "/library?kind=page&project=" + project.id);
      await untilHydrated(page);
      await page.getByRole("button", { name: "New page", exact: true }).click();
      await title.waitFor();
      await capture("empty");
      await title.fill("Payment notes");
      await body.fill("Offer a receipt.\n\n[[run:9999999|Prior build]] [[check:9999999|Prior checks]] " +
        "[[file:9999999/3|Receipt.swift]] [[pr:9999999|Prior pull request]]");
      const loseReply = async route => {
        const answer = await route.fetch();
        if (!answer.ok()) throw Error("First save failed");
        await route.abort("connectionreset");
      };
      await page.route("**/engine/canvas/pages", loseReply, { times: 1 });
      await button("Save").click();
      await pane.getByText(/Couldn’t confirm the save/).waitFor();
      await button("Save").click();
      await button("Edit").waitFor();
      const slug = await pane.getAttribute("data-canvas-pane");
      if (!/^page-[0-9a-f]{32}$/.test(slug) || !realpathSync(repo).startsWith(realpathSync(w.root) + "/")) {
        throw Error("Expected a new page in the isolated project");
      }
      created.push(join(repo, "docs", "pages", slug + ".md"));
      path = "/canvas/" + slug + "?project=" + project.id;
      await page.goto(base + path);
      await untilHydrated(page);
      await pane.getByText("Offer a receipt.", { exact: true }).waitFor();
      await capture("reading");
      for (const label of ["Prior build", "Prior checks", "Receipt.swift", "Prior pull request"]) {
        await button(label).click();
        await pane.getByText("This item is unavailable.", { exact: true }).waitFor();
        await button("Back to page").click();
        await button(label).waitFor();
      }
      const reading = await positions();
      await button("Edit").click();
      await body.waitFor();
      const writing = await positions();
      await button("Preview").click();
      await pane.getByText("Offer a receipt.", { exact: true }).waitFor();
      await capture("preview");
      const preview = await positions();
      await button("Write").click();
      await title.fill("Receipts");
      const lines = width === 1280 && colorScheme === "light" ? 2000 : 32;
      const mine = "Email the receipt.\n\n" + "Include the order number and total.\n".repeat(lines);
      await body.fill(mine);
      const innerScroll = await body.evaluate(node => node.scrollHeight - node.clientHeight);
      if ([writing, preview].some(mode => mode.some(([x,y], i) => x !== reading[i][0] || Math.abs(y - reading[i][1]) > 2)))
        throw Error("Canvas text moved " + JSON.stringify({ reading, writing, preview, innerScroll }));
      if (innerScroll > 1) throw Error(`Markdown scrolls internally by ${innerScroll}px`);
      const prompts = [];
      const leave = dialog => { prompts.push(dialog.type()); return dialog.accept(); };
      page.on("dialog", leave);
      try { await page.reload(); } finally { page.off("dialog", leave); }
      if (prompts.join() !== "beforeunload") throw Error("Expected one leave prompt, got " + prompts.join());
      await body.waitFor();
      if (await body.inputValue() !== mine || await title.inputValue() !== "Receipts") throw Error("Lost page draft");
      await capture("editing");
      const savePath = "**/engine/canvas/pages/" + slug;
      for (const [status, html, action] of [
        [409, "Toolroll restarted", /reconnect/i],
        [403, "Only approvers can edit", /copy your text/i],
      ]) {
        await page.route(savePath, route => route.fulfill({ status, contentType: "text/html", body: html }), { times: 1 });
        await button("Save").click();
        await pane.locator('[role="status"]').filter({ hasText: action }).waitFor();
        if (await body.inputValue() !== mine || !await button("Copy mine").isVisible()) throw Error("Lost text on refusal");
        await capture("refused-" + status);
      }
      await page.route("**/engine/canvas/pages/" + slug, route => route.abort("internetdisconnected"), { times: 1 });
      await button("Save").click();
      await pane.getByText(/Couldn’t confirm the save/).waitFor();
      if (await body.inputValue() !== mine) throw Error("Lost changes after disconnect");
      await capture("offline");
      // Lose the reply after the write reached disk. A retry must confirm that same save.
      await page.route(savePath, loseReply, { times: 1 });
      await button("Save").click();
      await pane.getByText(/Couldn’t confirm the save/).waitFor();
      await button("Preview").click();
      await pane.getByText(/Email the receipt/).first().waitFor();
      await page.keyboard.press("Meta+s");
      await button("Edit").waitFor();
      await button("Changes").click();
      await pane.locator(".cv-removed", { hasText: "Offer a receipt." }).waitFor();
      await pane.locator(".cv-added", { hasText: "Receipts" }).waitFor();
      await capture("changes");
      await button("Edit").click();
      await body.fill("Print the receipt.");
      const discard = page.waitForEvent("dialog");
      const escape = page.keyboard.press("Escape");
      const prompt = await discard;
      await prompt.dismiss();
      await escape;
      if (prompt.type() !== "confirm" || prompt.message() !== "Discard your unsaved changes?") throw Error("Missing discard prompt");
      if (await body.inputValue() !== "Print the receipt.") throw Error("Cancel dropped the draft");
      const file = join(repo, "docs", "pages", slug + ".md");
      const theirs = readFileSync(file, "utf8").replace("Email the receipt.", "Send a link.").replace(/^updated_by:.*$/m, "updated_by: Assistant");
      writeFileSync(file, theirs);
      await button("Save").click();
      await pane.locator(".cv-removed", { hasText: "Send a link." }).waitFor();
      await pane.locator(".cv-added", { hasText: "Print the receipt." }).waitFor();
      if (readFileSync(file, "utf8") !== theirs) throw Error("Overwrote concurrent edit");
      await pane.getByRole("alert").filter({ hasText: "Assistant" }).waitFor();
      await capture("conflict");
      await button("Edit latest").click();
      if (!(await body.inputValue()).includes("Send a link.")) throw Error("Missing latest revision");
      await body.fill("Send a link or print the receipt.");
      await button("Save").click();
      await button("Edit").waitFor();
    }
    const shared = await signIn("sam");
    try {
      await watchHydration(shared);
      await shared.goto(base + path);
      await untilHydrated(shared);
      const view = shared.locator("[data-canvas-pane]");
      const edit = view.getByRole("button", { name: "Edit", exact: true });
      const markdown = view.getByLabel("Markdown", { exact: true });
      await edit.click();
      await markdown.fill("Check the refund amount privately.");
      const stores = () => shared.evaluate(() => [sessionStorage, localStorage].map(store =>
        Object.keys(store).filter(key => key.startsWith("toolroll.page.")).length).join());
      if (await stores() !== "1,0") throw Error("Expected one draft in this tab only");
      for (const [trigger, overlay] of [["[aria-label=Account]", ".k-menu"], ["[data-rail-search]", "[role=dialog]"]]) {
        const dismissals = [];
        const dismiss = dialog => { dismissals.push(dialog.type()); return dialog.dismiss(); };
        shared.on("dialog", dismiss);
        try {
          await shared.locator(trigger).click();
          await shared.locator(overlay).waitFor();
          await shared.keyboard.press("Escape");
          if (dismissals.length) throw Error("Escape prompted to discard while an overlay was open");
          await shared.locator(overlay).waitFor({ state: "hidden" });
          if (await markdown.inputValue() !== "Check the refund amount privately.") throw Error("Escape lost draft");
        } finally { shared.off("dialog", dismiss); }
      }
      await shared.getByRole("button", { name: "Account", exact: true }).click();
      const prompts = [];
      shared.on("dialog", dialog => { prompts.push(dialog.type()); return dialog.accept(); });
      await shared.locator(".k-menu").getByRole("button", { name: "Sign out", exact: true }).click();
      await shared.waitForURL(base + "/login");
      if (prompts.join() !== "confirm" || await stores() !== "0,0") throw Error("Sign out must ask once and remove all page drafts");
      await shared.fill('input[name="name"]', "alex");
      await shared.fill('input[name="token"]', w.passwords.alex);
      await shared.press('input[name="token"]', "Enter");
      await shared.waitForURL(url => !url.pathname.startsWith("/login"));
      await shared.goto(base + path);
      await untilHydrated(shared);
      await edit.click();
      if (await markdown.inputValue() !== "Send a link or print the receipt.") throw Error("Another account inherited the draft");
    } finally { await shared.context().close(); }
    sql("UPDATE approver SET role='viewer' WHERE name='sam'");
    const reader = await signIn("sam");
    try {
      await live.viewer(reader);
      await reader.goto(base + path);
      const view = reader.locator("[data-canvas-pane]");
      await view.getByText("Send a link or print the receipt.").waitFor();
      if (await view.getByRole("button", { name: "Edit", exact: true }).count()) throw Error("Reader offered Edit");
    } finally { await reader.context().close(); }
  } finally {
    sql("UPDATE approver SET role='approver' WHERE name='sam'");
    for (const file of created) rmSync(file, { force: true });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
    live.close();
  }
});

await journey("pages", SCRIPTED, "What's new from the account menu on desktop and phone", [], async () => {
  const { parseChangelog } = await import("../dist/whats-new.js");
  const { versions } = parseChangelog(readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8"));
  const latest = versions.slice(0, 10);
  const sameDay = latest.findIndex((v, i) => i && versions[i - 1].date === v.date);
  const olderDate = latest.findIndex(v => v.date < versions[0].date);
  const mixed = versions.findIndex(v => (v.additions.length || v.actions.length) && v.improvements.length);
  const phone = await alexPhone("dark");
  for (const on of [page, phone]) {
    await watchHydration(on);
    await on.goto(base);
    await untilHydrated(on);
    // Split two releases from the same day, and migrate a date saved by the old page.
    const legacy = on === phone && olderDate > 0;
    const boundary = legacy ? olderDate : Math.max(1, sameDay);
    const visited = legacy ? versions[boundary].date : versions[boundary].version;
    await on.evaluate(value => localStorage.setItem("toolroll.whats-new.seen", value), visited);
    if (on === phone) await on.locator('.so-ph button[aria-label="Settings"]').click();
    await on.getByRole("button", { name: "Account", exact: true }).click();
    await on.locator(".k-menu").getByRole("button", { name: "What's new" }).click();
    await on.waitForURL(base + "/whats-new");
    await untilHydrated(on);
    if (on === phone) await on.locator(".so-ph").getByRole("heading", { level: 1, name: "What's new" }).waitFor();
    const cards = on.locator("main .whats-new > section");
    if (await cards.count() !== 10) throw Error("Expected one card for each of the latest 10 versions");
    for (const [i, v] of latest.entries()) {
      const header = cards.nth(i).locator("header");
      if (await header.locator("h2").innerText() !== v.version || await header.locator("time").getAttribute("datetime") !== v.date) {
        throw Error("Wrong version or date on card " + i);
      }
      if (v.improvements.length && !v.additions.length && !v.actions.length) {
        if (await cards.nth(i).locator("details").count()) throw Error("Improvements alone must stay visible");
        await cards.nth(i).getByRole("heading", { name: "Improvements", exact: true }).waitFor();
      }
    }
    const divider = on.getByText("You've seen the updates below");
    await divider.waitFor();
    if (await divider.evaluate(node => node.nextElementSibling?.querySelector("h2")?.textContent) !== versions[boundary].version) throw Error("Wrong last visit boundary");
    if (await on.evaluate(() => localStorage.getItem("toolroll.whats-new.seen")) !== versions[0].version) throw Error("Latest version was not saved");
    await on.screenshot({ path: join(w.out, `whats-new-${on === phone ? "phone" : "desktop"}.png`) });
    const fold = cards.nth(mixed).locator("details");
    await fold.getByText(`Improvements · ${versions[mixed].improvements.length}`, { exact: true }).waitFor();
    if (await fold.evaluate(node => node.open)) throw Error("Improvements should start closed");
    await fold.locator("summary").click();
    await fold.locator("p").first().waitFor();
    if (await on.evaluate(() => document.documentElement.scrollWidth > innerWidth)) throw Error("Updates overflow the viewport");
    await on.screenshot({ path: join(w.out, `whats-new-${on === phone ? "phone" : "desktop"}-open.png`) });
    await on.getByRole("link", { name: "Show earlier" }).click();
    await on.waitForURL(base + "/whats-new?before=" + versions[9].version);
    await cards.first().getByRole("heading", { level: 2, name: versions[10].version, exact: true }).waitFor();
    if (await on.getByText("You've seen the updates below").count()) throw Error("The divider repeated on an earlier page");
    await on.goBack();
    await on.waitForURL(base + "/whats-new");
    await divider.waitFor();
    await on.reload();
    await untilHydrated(on);
    await divider.waitFor();
    await on.goto(base + "/whats-new?before=0.0.0");
    await on.getByText("No updates to show yet.").waitFor();
    await on.getByRole("link", { name: "All release notes" }).waitFor();
  }
  await putPhoneDown();
});

await journey("pages", SCRIPTED, "Every main page opens without an error, in the one workspace look, on desktop and on a phone", [], async () => {
  const paths = ["/chat", "/", "/?view=needs-you", "/?view=board", "/?view=ready", "/?view=order", "/?scope=all", "/tasks/new", "/projects", "/flows", `/settings/knowledge?repo=${encodeURIComponent(repo)}`, "/settings", "/settings/models", "/settings/skills", `/settings/tools?repo=${encodeURIComponent(repo)}`, "/recipes",
    "/?view=done", "/system", "/code", "/kits", "/settings/lead/subagents", "/fleet", "/people"];
  // Retired pages (docs/plans/plain-toolroll.md P1.4, one-workspace S2a) answer with a permanent redirect to their place on Work.
  const retired = { "/tasks": "/", "/work": "/", "/inbox": "/", "/next": "/", "/workbench": "/", "/board": "/?view=board", "/queue": "/?view=order", "/review": "/?view=ready", "/done": "/?view=done" };
  const broken = [];
  const phone = await signIn("sam", { width: 390, height: 844 }, "dark");
  for (const path of paths) {
    for (const [who, on] of [["desktop", page], ["phone", phone]]) {
      const answer = await on.goto(`${base}${path}`);
      if (answer === null || answer.status() >= 400) { broken.push(`${who} ${path}: ${answer?.status()}`); continue; }
      // Live pages keep a stream open, so the network never goes quiet: wait for the workspace to render and settle instead.
      await on.waitForLoadState("load");
      await on.locator("[data-workspace-shell]").waitFor({ state: "attached", timeout: 5_000 }).catch(() => undefined);
      await settle(on);
      // Every signed-in page is inside the workspace: one navigation, one look.
      if (!(await on.evaluate(() => document.querySelector("[data-workspace-shell]") !== null))) { broken.push(`${who} ${path}: not in the workspace look`); continue; }
      // No page scrolls sideways on a phone.
      if (who === "phone") {
        const wide = await on.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        if (wide > 2) broken.push(`phone ${path}: scrolls sideways by ${wide}px`);
      }
    }
  }
  for (const [from, to] of Object.entries(retired)) {
    const answer = await page.request.get(`${base}${from}`, { maxRedirects: 0 });
    if (answer.status() !== 301 || answer.headers()["location"] !== to) broken.push(`${from}: ${answer.status()} → ${answer.headers()["location"]}`);
  }
  // An old link on the phone (a bookmark, an old push) lands on its place.
  await phone.goto(`${base}/next`);
  // Work, or Chat while a first run has filed nothing yet (pages.ts homeRedirect).
  if (!["/", "/chat"].includes(new URL(phone.url()).pathname)) broken.push(`an old /next link landed on ${phone.url()}`);
  // Storage, on both: what the next sweep would free, and the folders kept and why.
  for (const on of [page, phone]) {
    await on.goto(`${base}/settings/storage`);
    if (!(await on.locator("body").innerText()).includes("Storage")) broken.push("Settings → Storage didn't open");
    if (await on.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)) broken.push("Settings → Storage scrolls sideways");
    await on.screenshot({ path: join(w.out, `storage-${on === phone ? "phone" : "desktop"}.png`), fullPage: true });
  }
  // A page that doesn't exist is still a page in the workspace, not bare text.
  const missing = await page.goto(`${base}/no-such-page`);
  await page.locator("[data-workspace-shell]").waitFor({ state: "attached", timeout: 5_000 }).catch(() => undefined);
  await settle(page);
  if (missing?.status() !== 404 || !(await page.evaluate(() => document.querySelector("[data-workspace-shell]") !== null)) || !/Not found/.test(await page.locator("h1").last().innerText())) broken.push("a missing page isn't a workspace page saying Not found");
  await phone.context().close();
  w.openPages.splice(w.openPages.indexOf(phone), 1);
  if (broken.length > 0) throw new Error(broken.join("; "));
  return { pages: paths.length * 2 + 1 };
});

await journey("console", SCRIPTED, "Sign-in hardening and the audit trail: five wrong passwords lock a name, and its sign-ins and a policy change (with what changed) are in the action ledger and its CSV; /healthz answers", [], async () => {
  // A throwaway account, so the lock touches no one else's checks.
  const casey = `casey-${randomBytes(3).toString("hex")}`, secret = `casey-${randomBytes(8).toString("hex")}`;
  cli(["approver", "add", casey, "--password", secret, ...auth]);
  const context = await w.browser.newContext();
  const guest = await context.newPage();
  const tryPassword = async attempt => {
    await guest.goto(`${base}/login`);
    await guest.fill('input[name="name"]', casey); await guest.fill('input[name="token"]', attempt);
    await Promise.all([guest.waitForLoadState("load"), guest.press('input[name="token"]', "Enter")]);
    return (await guest.locator("body").innerText()).replace(/\s+/g, " ");
  };
  for (let i = 0; i < 5; i++) await tryPassword("not-the-password");
  const locked = await tryPassword(secret);
  if (!/Too many wrong passwords\. Try again in 15 minutes\./.test(locked) || !guest.url().includes("/login")) throw new Error(`the right password after five wrong ones: ${locked.slice(0, 200)}`);
  await context.close();
  // A policy change, the way Settings makes it, and back. Widening to Full access takes the password (back to Auto
  // needs none): without it nothing changes.
  await page.goto(`${base}/settings`);
  const unproved = await page.request.post(`${base}/settings/permission-default`, { form: { csrf: await csrfOf(page), "permission-mode": "bypassPermissions" }, headers: await keyedHeaders(page, { origin: base }), maxRedirects: 0 });
  if (!/Enter(%20|\+| )your(%20|\+| )Toolroll(%20|\+| )password/.test(unproved.headers()["location"] ?? "")) throw new Error(`Full access without the password: ${unproved.status()} ${unproved.headers()["location"]}`);
  for (const mode of ["bypassPermissions", "auto"]) {
    const changed = await page.request.post(`${base}/settings/permission-default`, { form: { csrf: await csrfOf(page), "permission-mode": mode, password: w.passwords.alex }, headers: await keyedHeaders(page, { origin: base }), maxRedirects: 0 });
    if (changed.status() !== 303) throw new Error(`the permission default refused ${mode}: ${changed.status()}`);
  }
  await page.goto(`${base}/ledger?source=sign-in`); await page.waitForSelector("[data-ledger-id]");
  const signIns = (await page.locator(".h-audit-list").innerText()).replace(/\s+/g, " ");
  if (!signIns.includes(casey) || !/account locked/.test(signIns) || !/5 wrong passwords in a row; locked for 15 minutes/.test(signIns)) throw new Error(`the sign-in events: ${signIns.slice(0, 300)}`);
  await page.goto(`${base}/ledger?source=policy`); await page.waitForSelector("[data-ledger-id]");
  const policy = (await page.locator(".h-audit-list").innerText()).replace(/\s+/g, " ");
  if (!/permission default changed/.test(policy) || !policy.includes("Auto → Full access") || !policy.includes("Full access → Auto")) throw new Error(`the policy events: ${policy.slice(0, 300)}`);
  await shot("ledger-policy");
  const csv = await (await page.request.get(`${base}/ledger?format=csv&source=policy`)).text();
  if (!csv.split("\r\n")[0].includes('"Detail"') || !csv.includes("Auto → Full access")) throw new Error(`the CSV: ${csv.slice(0, 300)}`);
  const health = await page.request.get(`${base}/healthz`);
  if (health.status() !== 200 || (await health.json()).status !== "ok") throw new Error(`/healthz: ${health.status()}`);
  return { locked: casey };
});

await journey("console", SCRIPTED, "Sessions and API tokens: a read token made in Settings is shown once on a page with no script, a script reads with it but can't file work, and once revoked it names no one; this browser is in the sessions list", [], async () => {
  await page.goto(`${base}/settings/sessions`);
  await page.waitForSelector("[data-session]");
  if (!/This browser/.test(await page.locator("#signed-in").innerText())) throw new Error("the sessions list doesn't mark this browser");
  await page.locator("details.k-disclose:has(#token-form)").evaluate(one => { one.open = true; });
  await page.fill('#token-form input[name="name"]', "e2e-dashboard");
  await page.selectOption('#token-form select[name="access"]', "read");
  await kitSave(page, page.locator("#token-form"), { password: w.passwords.alex });
  if ((await page.locator("script").count()) !== 0) throw new Error("the page showing the token carries a script");
  const token = (await page.locator(".k-secret-val").innerText()).trim();
  if (!/^so_[a-f0-9]{12}_[A-Za-z0-9_-]{43}$/.test(token)) throw new Error(`the token: ${token.slice(0, 12)}…`);
  await shot("api-token-shown");
  const headers = { authorization: `Bearer ${token}` };
  const reads = await fetch(`${base}/ledger?format=json`, { headers, redirect: "manual" });
  if (reads.status !== 200) throw new Error(`a read with the token: ${reads.status}`);
  // The console serves only the shop. Even an all-projects token cannot inspect its parent.
  const outside = `thread:project:${w.root}`;
  for (const argv of [["read", outside], ["wait", "--for", outside + ":idle", "--timeout", "0"]]) {
    if ((await remoteCli(token, argv, 1)).reason !== "not-found") throw new Error(`Remote ${argv[0]} did not hide an outside thread.`);
  }
  const writes = await fetch(`${base}/tasks/add`, { method: "POST", headers, body: new URLSearchParams({ title: "from a read token", repo }), redirect: "manual" });
  if (writes.status !== 403) throw new Error(`a read token filed work: ${writes.status}`);
  await page.goto(`${base}/settings/sessions`);
  // Changing tokens always takes the typed password (Fast's always-confirm list), revoking included.
  const revokeForm = page.locator('[data-token] form[id^="revoke-"]').first();
  await kitSave(page, revokeForm, { password: w.passwords.alex, button: revokeForm.locator('button:has-text("Revoke")') });
  const after = await fetch(`${base}/ledger?format=json`, { headers, redirect: "manual" });
  if (after.status !== 303) throw new Error(`the revoked token still answers: ${after.status}`);
  if (rows("SELECT 1 FROM action_ledger WHERE action = 'API token revoked: e2e-dashboard'").length !== 1) throw new Error("the revocation isn't in the ledger");
  await shot("sessions-and-tokens");
  return { token: "revoked" };
});

const APPROVAL_RULES = "Approval rules: with 'someone other than the requester' on, the task alex filed can't be approved by alex; sam approves it, and the task says who filed it";
await journey("console", SCRIPTED, APPROVAL_RULES, [], async () => {
  await page.goto(`${base}/settings/approval?repo=${encodeURIComponent(repo)}`);
  await page.locator('#rules-form label.k-switch:has(input[name="not_requester"])').click();
  if (!(await page.locator('#rules-form input[name="not_requester"]').isChecked())) throw new Error("the switch didn't turn on");
  await kitSave(page, page.locator("#rules-form"), { password: w.passwords.alex });
  if (!/Saved\./.test(await page.locator("#rules").innerText())) throw new Error(`the rules weren't saved: ${(await page.locator("body").innerText()).slice(0, 300)}`);
  const id = "e2e-rules";
  try {
    const filed = await post("/tasks/add", { id, title: "Rename the helper in src/math.js", repo, "planning-policy": "choice" });
    if (filed.status >= 400) throw new Error(`filing: ${filed.status} ${filed.body.slice(0, 200)}`);
    if (rows(`SELECT filed_by FROM task_ref WHERE external_id = '${id}'`)[0]?.filed_by !== "alex") throw new Error("the task doesn't record who filed it");
    cli(["task", "hold", id, "--reason", "e2e: approval rules only", ...auth]);
    cli(["task", "scope", id, "--goal", "Rename the helper in src/math.js.", "--acceptance", "the helper is renamed|check", ...auth]);
    await page.goto(`${base}/t/${id}`);
    // The plan's own approval box: its one primary, and the password in its popover when it asks for one.
    const form = page.locator("form[data-task-approval]");
    await form.waitFor({ timeout: 15_000 });
    await form.locator("button.k-btn-primary:visible").first().click();
    const pop = page.getByRole("dialog", { name: "Confirm with your password" });
    if (await pop.waitFor({ state: "visible", timeout: 3_000 }).then(() => true, () => false)) {
      await pop.locator('input[name="token"]').fill(w.passwords.alex);
      await pop.locator('button[type="submit"]').click();
    }
    // The refusal: on the page the native form loads, or said in place where the approval was one click.
    await until("alex's own approval to be refused", async () => /You filed this task/.test(await page.locator("body").innerText().catch(() => "")), { timeoutMs: 30_000, everyMs: 300 })
      .catch(async () => { throw new Error(`alex's own approval wasn't refused: ${(await page.locator("body").innerText()).slice(0, 300)}`); });
    if (rows(`SELECT approved_by FROM task_scope WHERE task_id = '${id}'`)[0]?.approved_by) throw new Error("alex approved their own task");
    await shot("approval-rules-refused");
    const shown = cli(["task", "show", id]);
    cli(["task", "approve", id, "--yes", "--digest", shown.scope.digest, "--terms", shown.approvalTerms, "--as", "sam", "--token", w.passwords.sam]);
    if (rows(`SELECT approved_by FROM task_scope WHERE task_id = '${id}'`)[0]?.approved_by !== "sam") throw new Error("sam's approval didn't seal it");
    return { filedBy: "alex", approvedBy: "sam" };
  } finally {
    cli(["task", "state", id, "cancelled", "--reason", "e2e: approval rules only"]);
    cli(["project", "rules", "--repo", repo, "--not-requester", "off", ...auth]);
  }
});

// The evidence pack it reads is of the task the approval rules journey filed.
await journey("console", SCRIPTED, "Audit: the ledger chain verifies, a checkpoint made on the ledger page verifies from the command line, and the task's evidence pack names who filed and who approved it", [APPROVAL_RULES], async () => {
  await page.goto(`${base}/ledger`);
  if (await page.locator('[data-ledger-chain="ok"]').count() !== 1) throw new Error(`the chain: ${(await page.locator(".h-chain").innerText()).slice(0, 200)}`);
  await Promise.all([page.waitForNavigation(), page.locator('.h-chain form[action="/ledger/checkpoint"] button').click()]);
  const checkpoint = (await page.locator(".h-chain .h-select").innerText()).trim();
  if (!/^\d+:[0-9a-f]{64}$/.test(checkpoint)) throw new Error(`the checkpoint: ${checkpoint.slice(0, 80)}`);
  const verified = cli(["ledger", "verify", "--checkpoint", checkpoint]);
  if (verified.ok !== true || verified.outside?.ok !== true) throw new Error(`ledger verify: ${JSON.stringify(verified).slice(0, 300)}`);
  await shot("ledger-chain");
  const id = "e2e-rules";
  // The task's Full record is its Record section (one-workspace plan S1); the old address opens it too.
  await page.goto(`${base}/t/${id}`);
  if (await page.locator(`a[href="/t/${id}?tab=record#record"]`).count() === 0) throw new Error("the task page has no Full record link to its Record section");
  await page.goto(`${base}/t/${id}/evidence`);
  if (!new URL(page.url()).search.includes("tab=record")) throw new Error(`the old record address landed on ${page.url()}`);
  const pack = page.locator(`[data-evidence-pack="${id}"]`);
  await pack.waitFor({ timeout: 15_000 });
  if (await pack.locator("script").count() !== 0) throw new Error("the evidence pack carries a script");
  const text = await pack.innerText();
  if (!/Filed[\s\S]*alex/.test(text) || !/Approved[\s\S]*sam/.test(text)) throw new Error(`the pack page: ${text.slice(0, 400)}`);
  await shot("evidence-pack");
  await page.setViewportSize({ width: 390, height: 844 });
  if (await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)) throw new Error("the evidence pack scrolls sideways on a phone");
  await shot("evidence-pack-phone");
  await page.setViewportSize({ width: 1440, height: 900 });
  const download = await page.request.get(`${base}/t/${id}/evidence?format=json`);
  const json = await download.json();
  if (json.versions?.[0]?.filedBy?.name !== "alex" || json.versions?.[0]?.scope?.approved?.by !== "sam" || json.ledger?.chain?.ok !== true) throw new Error(`the pack JSON: ${JSON.stringify(json).slice(0, 300)}`);
  if (!json.ledger.entries.every(one => one.seal !== null)) throw new Error("an entry in the pack isn't sealed");
  const fromCli = cli(["task", "evidence", id]);
  if (fromCli.pack?.versions?.[0]?.scope?.approved?.by !== "sam") throw new Error("task evidence on the command line");
  return { checkpoint: checkpoint.split(":")[0], entries: json.ledger.entries.length };
});

await journey("console", SCRIPTED, "Monitoring: a webhook set in Settings gets the audit stream, signed with the secret shown once; /metrics answers an operator", [], async () => {
  const got = [];
  const receiver = createHttpServer((request, response) => {
    let body = "";
    request.on("data", chunk => { body += chunk; });
    request.on("end", () => { got.push({ signature: String(request.headers["x-standing-orders-signature"] ?? ""), body }); response.end(); });
  });
  const port = await freePort();
  await new Promise(resolve => receiver.listen(port, "127.0.0.1", resolve));
  try {
    await page.goto(`${base}/settings/monitoring`);
    await page.fill('#monitoring-form input[name="webhook"]', `http://127.0.0.1:${port}/audit`);
    await kitSave(page, page.locator("#monitoring-form"), { password: w.passwords.alex });
    if ((await page.locator("script").count()) !== 0) throw new Error("the page showing the signing secret carries a script");
    const secret = (await page.locator(".k-secret-val").innerText()).trim();
    if (!/^whsec_[A-Za-z0-9_-]{43}$/.test(secret)) throw new Error(`the signing secret: ${secret.slice(0, 12)}…`);
    await until("the webhook to receive the audit stream", () => got.length > 0, { timeoutMs: 30_000 });
    const [first] = got;
    const [t, v1] = first.signature.split(",").map(part => part.split("=")[1]);
    const expected = (await import("node:crypto")).createHmac("sha256", secret).update(`${t}.${first.body}`).digest("hex");
    if (v1 !== expected) throw new Error("the delivery's signature doesn't match the secret shown");
    const events = JSON.parse(first.body).events;
    if (!Array.isArray(events) || events.length === 0 || !events.every(one => one.seal?.hash?.length === 64)) throw new Error(`the events: ${first.body.slice(0, 200)}`);
    await page.goto(`${base}/settings/monitoring`);
    await page.locator('[data-monitoring="webhook"][data-state="ok"]').waitFor({ timeout: 15_000 });
    await shot("monitoring");
    await page.setViewportSize({ width: 390, height: 844 });
    if (await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)) throw new Error("the Monitoring page scrolls sideways on a phone");
    await shot("monitoring-phone");
    await page.setViewportSize({ width: 1440, height: 900 });
    const metrics = await page.request.get(`${base}/metrics`);
    const text = await metrics.text();
    if (metrics.status() !== 200 || !/toolroll_ledger_chain_ok 1/.test(text) || !/toolroll_monitoring_lag_entries\{destination="webhook"\}/.test(text)) throw new Error(`/metrics: ${metrics.status()} ${text.slice(0, 300)}`);
    if (rows("SELECT 1 FROM action_ledger WHERE action = 'monitoring changed'").length !== 1) throw new Error("the change isn't in the ledger");
    return { events: events.length };
  } finally {
    // Turn it off again, so later checks don't stream.
    await page.goto(`${base}/settings/monitoring`);
    await page.fill('#monitoring-form input[name="webhook"]', "");
    await kitSave(page, page.locator("#monitoring-form"), { password: w.passwords.alex }).catch(() => undefined);
    await new Promise(resolve => receiver.close(resolve));
  }
});

/**
 * Show advanced features (Settings → General): a new account's menus leave out advanced features (Spend, Flows, Agents and the rest). A journey
 * that uses one of their entry points turns "Show advanced features" on first, through the real switch, and checks that
 * the page and the person's saved row followed: the rail is Work · Chat · Settings either way (one workspace S2a), so the
 * page's own workspace says whether advanced entry points (Flows and Agents in Search) are shown. Already on (an earlier
 * journey in this world): nothing to do.
 */
async function showAdvanced(on, who = "alex") {
  const saved = () => rows(`SELECT advanced FROM view_preference WHERE account = '${who}'`)[0]?.advanced ?? null;
  if (saved() === 1) return;
  // Settings → General's Advanced section (the old /settings/advanced redirects there).
  await on.goto(`${base}/settings/general?section=advanced`);
  const section = on.locator("#show-advanced");
  await section.waitFor({ timeout: 15_000 });
  const advancedShown = () => on.evaluate(() => { try { return JSON.parse(document.getElementById("standing-orders-workspace-data")?.textContent ?? "{}").advanced !== false; } catch { return null; } });
  if (await advancedShown() !== false) throw new Error("advanced entry points are shown before Show advanced features is on");
  if (await on.locator('.so-rail a[href="/flows"]').count() !== 0) throw new Error("Flows is on the rail");
  await Promise.all([on.waitForNavigation(), section.locator('button[type="submit"]', { hasText: "Turn on" }).click()]);
  await until("the page to show advanced entry points (Flows and Agents in Search)", async () => await advancedShown() === true, { timeoutMs: 15_000, everyMs: 250 });
  if (saved() !== 1) throw new Error(`Show advanced features wasn't saved for ${who}: ${JSON.stringify(rows("SELECT * FROM view_preference"))}`);
}

await journey("console", SCRIPTED, "Spend: API dollars, plan usage and unknown cost show apart; a limit set on Settings → Spend is listed on the Spend page, and the month downloads as CSV", [], async () => {
  // Spend and Work's usage line are advanced features: on for this person first, through Settings → Advanced.
  await showAdvanced(page);
  await page.goto(`${base}/spend`);
  await page.locator('.spend-sum [data-amount-kind="api"]').waitFor({ timeout: 15_000 });
  if (await page.locator(".spend-sum > [data-amount-kind]").count() !== 3) throw new Error("the Spend page doesn't show its three figures");
  // Spend limits live on the Spend page now; the old Settings → Spend address lands there.
  await page.goto(`${base}/settings/spend`);
  if (new URL(page.url()).pathname !== "/spend") throw new Error(`Settings → Spend went to ${page.url()}`);
  const everything = page.locator(".spend-lim", { has: page.locator(".spend-lim-t", { hasText: /^Everything/ }) }).first();
  await Promise.all([page.waitForNavigation(), everything.locator(".spend-lim-a a").click()]);
  const add = page.locator("form[data-spend-limit]");
  await add.waitFor({ timeout: 15_000 });
  await add.locator('input[name="usd"]').fill("500");
  if (await add.locator('input[name="password"]').count() > 0) await add.locator('input[name="password"]').fill(w.passwords.alex);
  await Promise.all([page.waitForNavigation(), add.locator('button[value="save"]').first().click()]);
  await page.goto(`${base}/spend`);
  const budget = page.locator(".spend-lim[data-budget]").first();
  if (!/Everything/i.test(await budget.innerText()) || !/\$500/.test(await budget.innerText())) throw new Error(`the budget: ${(await page.locator("#limits, body").first().innerText()).slice(0, 400)}`);
  if (rows("SELECT 1 FROM budget WHERE scope_kind = 'installation' AND removed_at IS NULL").length !== 1) throw new Error("the budget isn't kept");
  await shot("spend");
  await page.setViewportSize({ width: 390, height: 844 });
  if (await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)) throw new Error("the Spend page scrolls sideways on a phone");
  await shot("spend-phone");
  await page.setViewportSize({ width: 1440, height: 900 });
  const csv = await page.request.get(`${base}/spend?format=csv`);
  if (csv.status() !== 200 || !(await csv.text()).includes("time_utc,source,role,project,person")) throw new Error(`the CSV: ${csv.status()}`);
  // Work folds usage (the limit, and the selected provider's plan windows) to one line; its link opens Spend,
  // where the limit has its meter and the plan's windows are tiles.
  await page.goto(`${base}/?view=all`);
  const usage = page.locator("[data-usage-summary]");
  await usage.waitFor({ timeout: 15_000 });
  if (!/\d+%/.test(await usage.innerText())) throw new Error(`the usage line: ${await usage.innerText()}`);
  await Promise.all([page.waitForURL(url => url.pathname === "/spend"), usage.locator("a").click()]);
  if (new URL(page.url()).pathname !== "/spend") throw new Error(`the usage line opened ${page.url()}`);
  await page.locator('.spend-lim[data-budget] [role="meter"]').first().waitFor({ timeout: 15_000 });
  const providerRan = rows(`SELECT 1 FROM run WHERE provider = '${w.agentProvider}' AND tokens_in IS NOT NULL LIMIT 1`).length > 0;
  if (providerRan && await page.locator(`[data-limit^="${w.agentProvider}:"]`).count() === 0) throw new Error(`${w.agentProvider} ran but Tasks shows no usage window: ${JSON.stringify(rows("SELECT * FROM provider_limit"))}`);
  await shot("limits");
  // Leave nothing that could hold later checks' work back.
  cli(["budget", "remove", "--all", ...auth]);
  return { budget: "$500 a month" };
});

await journey("console", SCRIPTED, "Read a task and wait for its cancellation from the command line", [], async () => {
  const id = "read-receipt-labels", title = "Clarify receipt labels";
  cli(["task", "add", title, "--id", id, "--repo", repo, ...auth]);
  cli(["task", "hold", id, "--reason", "Review the sample receipt first", ...auth]);
  const text = cli(["read", "task", id, ...auth], { json: false });
  if (!text.includes(title)) throw new Error("The task title is missing.");
  const thread = `thread:task:${id}`;
  const empty = cli(["read", thread, ...auth]);
  const idle = cli(["wait", "--for", thread + ":idle", "--timeout", "0", ...auth]);
  if (empty.items.length || empty.state !== "idle" || idle.state !== empty.state) throw new Error("The new task’s conversation should be idle.");
  const pending = cli(["wait", "--for", `task:${id}:cancelled`, "--timeout", "0", ...auth], { ok: [2] });
  if (pending.reason !== "timeout") throw new Error("A held task was reported as cancelled.");
  cli(["task", "state", id, "cancelled", "--reason", "The receipt wording is already clear."]);
  const settled = cli(["wait", "--for", `task:${id}:cancelled`, "--timeout", "0", ...auth]);
  const saved = cli(["read", `task:${id}`, ...auth]);
  if (settled.state !== "cancelled" || saved.task.id !== id || saved.state !== settled.state) throw new Error("The saved task and wait disagree.");
});

await journey("console", SCRIPTED, "The command line answers: the task list, the approvers, the project's check, and help", [], async () => {
  const list = cli(["task", "list"]);
  const people = cli(["approver", "list"]);
  const verify = cli(["verify", "show", "--repo", repo], { json: false });
  const help = execFileSync(process.execPath, [w.bin, "--help"], { encoding: "utf8", env: checkedEnv(process.env, { NODE_OPTIONS: "" }) });
  if (list === null || typeof list !== "object") throw new Error("task list didn't answer as JSON");
  if (!JSON.stringify(people).includes("sam")) throw new Error(`the approvers: ${JSON.stringify(people).slice(0, 200)}`);
  if (!/npm test/.test(verify)) throw new Error(`the project's check: ${verify.slice(0, 200)}`);
  if (!/task/.test(help)) throw new Error("help doesn't mention tasks");
  if (!/^Toolroll: /i.test(help) || !/toolroll task add/.test(help)) throw new Error(`help doesn't name the toolroll command: ${help.slice(0, 200)}`);
});

await journey("console", SCRIPTED, "Archive old tasks: Needs you → Archive old tasks shows each one and why → untick one, confirm with your password → it's gone from Needs you; Archived → Restore brings it back", [], async () => {
  // Two finished tasks from long ago (their age set directly, as time would): the preview offers both, with why.
  for (const [id, title] of [["tidy-old-copy", "Old onboarding copy"], ["tidy-old-banner", "Old launch banner"]]) {
    cli(["task", "add", title, "--id", id, "--repo", repo]);
    sql(`UPDATE task SET state = 'done', updated_at = '2026-01-05T10:00:00.000Z' WHERE id = '${id}'`);
  }
  const archivedNow = () => rows("SELECT r.external_id id FROM task_archive a JOIN task_ref r ON r.id = a.task_ref ORDER BY id").map(one => one.id);
  // A task's row in the Tasks list (the whole row is its link).
  const taskRow = id => page.locator(`.k-row:has(a.k-row-t[href="/t/${id}"])`);
  await page.goto(`${base}/?view=needs-you`);
  await taskRow("tidy-old-copy").first().waitFor({ timeout: 15_000 });
  // Archive old tasks is in the list's task tools menu.
  await page.locator('button[aria-label="More task tools"]:visible').first().click();
  await Promise.all([page.waitForNavigation(), page.locator(".k-pop-menu button", { hasText: "Archive old tasks" }).first().click()]);
  const preview = page.locator("form#put-away");
  await preview.waitFor({ timeout: 15_000 });
  const text = await page.locator("body").innerText();
  if (!/Finished more than 14 days ago/.test(text) || !/Old onboarding copy/.test(text) || !/untouched for more than 14 days/.test(text)) throw new Error(`the preview: ${text.slice(0, 400)}`);
  await shot("put-away-preview");
  await preview.locator('input[name="task"][value="tidy-old-banner"]').uncheck();
  const password = preview.locator('input[name="password"]');
  if (await password.count() > 0) await password.fill(w.passwords.alex);
  await Promise.all([page.waitForURL(url => url.pathname === "/" && url.searchParams.get("view") === "archived"), preview.locator("button.kit-save").click()]);
  if (!page.url().endsWith("/?view=archived")) throw new Error(`after putting away: ${page.url()} — ${(await page.locator("body").innerText()).slice(0, 300)}`);
  if (JSON.stringify(archivedNow()) !== JSON.stringify(["tidy-old-copy"])) throw new Error(`put away: ${JSON.stringify(archivedNow())}`);
  await taskRow("tidy-old-copy").first().waitFor({ timeout: 15_000 });
  if (!/Archived by alex: Finished/.test(await page.locator("body").innerText())) throw new Error("Archived doesn't say who put it away and why");
  await shot("put-away-archived");
  await page.goto(`${base}/?view=needs-you`);
  await page.locator("[data-work-list], .so-work-list, .k-empty").first().waitFor({ timeout: 15_000 });
  if (await taskRow("tidy-old-copy").count() !== 0) throw new Error("a put-away task is still in Needs you");
  await page.goto(`${base}/?view=archived`);
  await Promise.all([page.waitForNavigation(), taskRow("tidy-old-copy").locator('[data-tidy-act="restore"] button').first().click()]);
  if (archivedNow().length !== 0) throw new Error(`Restore left: ${JSON.stringify(archivedNow())}`);
  // The same preview on a phone.
  const phone = await alexPhone();
  await phone.goto(`${base}/tasks/archive`);
  await phone.locator("form#put-away").waitFor({ timeout: 15_000 });
  await settle(phone);
  await phone.screenshot({ path: join(w.out, "put-away-preview-phone.png") });
  // The same tasks can be selected and archived by hand on both screens. Search appears once the list is long.
  const others = ["one", "two", "three", "four"].map(name => `tidy-other-${name}`);
  for (const id of others) {
    cli(["task", "add", `Spare note ${id.slice(11)}`, "--id", id, "--repo", repo]);
    sql(`UPDATE task SET state = 'done', updated_at = '2026-01-05T10:00:00.000Z' WHERE id = '${id}'`);
  }
  for (const screen of [page, phone]) {
    await watchHydration(screen);
    for (const stale of [true, false]) {
      await gotoSettled(screen, `${base}/?view=needs-you`);
      await untilHydrated(screen);
      const search = screen.getByRole("searchbox", { name: "Search this page" });
      await search.fill("no such task here");
      await screen.getByText("No matches on this page.").waitFor();
      await search.fill("Old");
      if (!(await screen.locator("[data-work-select-toggle]").count())) await screen.getByLabel("More task tools").click();
      await screen.getByRole("button", { name: "Select", exact: true }).first().click();
      if (stale) {
        // A ticked task that a change takes out of the search is dropped: no act reaches a task that isn't on screen.
        const title = (id, words) => { sql(`UPDATE task SET title = '${words}' WHERE id = '${id}'`); return screen.evaluate(() => window.dispatchEvent(new CustomEvent("so:workspace-nudge"))); };
        await title("tidy-old-copy", "Notice one");
        await title("tidy-old-banner", "Notice two");
        await search.fill("notice");
        for (const id of ["tidy-old-copy", "tidy-old-banner"]) await screen.locator(`[data-work-pick="${id}"]`).check();
        await title("tidy-old-copy", "Old onboarding copy");
        await screen.locator('[data-row="tidy-old-copy"]').waitFor({ state: "detached" });
        await screen.locator("[data-work-select-bar]").getByText("1 selected", { exact: true }).waitFor();
        await title("tidy-old-banner", "Old launch banner");
        await search.fill("Old");
      }
      await screen.locator('[data-work-pick="tidy-old-copy"]').check();
      // The page takes in a change between the two ticks: the first tick stays.
      sql(`UPDATE task SET title = 'Old launch banner, renamed' WHERE id = 'tidy-old-banner'`);
      await screen.evaluate(() => window.dispatchEvent(new CustomEvent("so:workspace-nudge")));
      await screen.locator('[data-row="tidy-old-banner"]').getByText("Old launch banner, renamed").waitFor();
      await screen.locator('[data-work-pick="tidy-old-banner"]').check();
      await screen.locator("[data-work-select-bar]").getByRole("button", { name: "Archive", exact: true }).click();
      const confirm = screen.getByRole("button", { name: "Archive 2 tasks" });
      await confirm.waitFor();
      if (stale) sql(`UPDATE task SET title = 'Old launch banner for ${"international subscribers ".repeat(5)}' WHERE id = 'tidy-old-banner'`);
      if (await screen.evaluate(() => document.querySelector(".so-work-batch").scrollWidth > document.querySelector(".so-work-batch").clientWidth)) throw new Error("Archive preview overflowed");
      await confirm.click();
      if (stale) {
        await screen.locator("[data-work-said]").filter({ hasText: "Stopped at" }).waitFor();
        if (archivedNow().length) throw new Error("A changed selection was archived");
      }
    }
    await screen.locator("[data-work-said]").getByText("2 archived.").waitFor();
    sql("UPDATE task SET title = 'Old launch banner' WHERE id = 'tidy-old-banner'");
    if (archivedNow().length !== 2) throw new Error("The selection was not archived");
    if (await screen.evaluate(() => document.documentElement.scrollWidth > innerWidth)) throw new Error("Work overflowed");
    for (const id of ["tidy-old-copy", "tidy-old-banner"]) {
      await watchHydration(screen); await screen.goto(`${base}/?view=archived`); await untilHydrated(screen);
      await Promise.all([screen.waitForNavigation(), screen.locator(`[data-row="${id}"] [data-tidy-act="restore"] button`).click()]);
    }
  }
  sql("UPDATE task SET state = 'cancelled' WHERE id LIKE 'tidy-other-%'");
  await putPhoneDown();
});

// ------------------------------------------------------------------ a task, from an idea to an accepted result

const refOf = id => rows(`SELECT id, plan FROM task_ref WHERE external_id = '${id}'`)[0];
const latestBuild = id => rows(`SELECT r.id, r.outcome, r.finished_at FROM run r JOIN task_ref t ON t.id = r.task_ref WHERE t.external_id = '${id}' AND r.role = 'builder' ORDER BY r.id DESC LIMIT 1`)[0];
const taskState = id => rows(`SELECT state FROM task WHERE id = '${id}'`)[0]?.state;
/** The planner's attempts on a task so far, in words: "run 3 failed (repair agent exit 1), run 4 …". */
const plannerRuns = id => rows(`SELECT r.id, r.outcome, r.reason, r.handoff FROM run r JOIN task_ref t ON t.id = r.task_ref WHERE t.external_id = '${id}' AND r.role = 'planner' ORDER BY r.id`)
  .map(one => `run ${one.id} ${one.outcome ?? "running"}${one.reason ? ` (${[one.reason, one.handoff].filter(Boolean).join(": ")})` : ""}`).join(", ") || "none yet";
// The worker gives a failed planning attempt two more tries, 1 then 2 minutes apart (claim.ts PLAN_BACKOFF_MS), and one
// attempt can take a few minutes with its structured repair: the wait fits all three, and ends early once planning is held
// for a person (every attempt failed, or an answer failed validation), since nothing more comes then.
const PLANNER_MS = 3 * REAL_TURN_MS;
async function plannerDrafted(id, what, ready = ref => ref?.plan === "drafted") {
  return until(what, async () => {
    const ref = refOf(id);
    if (ready(ref)) return ref;
    const held = rows(`SELECT i.kind FROM incident i JOIN run r ON r.id = i.run JOIN task_ref t ON t.id = r.task_ref WHERE t.external_id = '${id}' AND r.role = 'planner' AND i.resolved_at IS NULL`)[0];
    if (held !== undefined) throw new GiveUp(`planning is held for a person (${held.kind}); planner attempts: ${plannerRuns(id)}`);
    return null;
  }, { timeoutMs: PLANNER_MS, everyMs: 5000, seen: () => `plan ${refOf(id)?.plan ?? "missing"}; planner attempts: ${plannerRuns(id)}` });
}
/** Approve a task's scope on its page: the plan's approval box asks for the password only when the rules need it (a
 * popover), one click when a password is remembered on this computer; either way the server proves alex again. */
/** Work never asks for a password: a plan that needs one shows one link in the panel, and the link loads the task page as
 * a document with no live connection. */
async function reviewFromHome(id) {
  await watchHydration(page);
  await page.goto(`${base}/`);
  await untilHydrated(page);
  const row = page.locator(`[data-work] [data-row="${id}"] .k-row-t`).first();
  await row.waitFor({ timeout: 15_000 });
  await row.click();
  // Fast mode (the owner's own session stands in for the password) offers Approve right in Work; Secure mode only offers
  // Review the plan, which opens the task page where the password is asked.
  const review = page.locator("[data-work-panel] [data-home-review][data-full-load]");
  const quick = page.locator("[data-work-panel] [data-home-approve]");
  await review.or(quick).first().waitFor({ timeout: 15_000 });
  if (await quick.count() > 0) {
    if (rows("SELECT mode FROM owner_mode WHERE id = 1")[0]?.mode === "secure") throw new Error("Work offers Approve in Secure mode, where the plan needs a password");
    return;
  }
  if (await page.locator("[data-home-approve]").count() > 0) throw new Error("Work offers Approve for a plan that needs a password");
  if (await page.locator('[data-work] input[type="password"]').count() > 0) throw new Error("Work asks for a password");
  await page.evaluate(() => { window.__sameDocument = true; });
  const streams = [];
  const heard = request => { if (request.resourceType() === "eventsource" || new URL(request.url()).pathname === "/live") streams.push(request.url()); };
  page.on("request", heard);
  try {
    await Promise.all([page.waitForURL(url => url.pathname === `/t/${id}`, { timeout: 30_000 }), review.click()]);
    if (new URL(page.url()).pathname !== `/t/${id}`) throw new Error(`Review the plan opened ${page.url()}`);
    if (await page.evaluate(() => window.__sameDocument === true).catch(() => false)) throw new Error("the password approval opened in place, not as a document");
    await page.locator("form[data-task-approval]").waitFor({ timeout: 15_000 });
    await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined);
    if (streams.length > 0) throw new Error(`the password approval's page opened a live connection: ${streams.join(", ")}`);
  } finally { page.off("request", heard); }
}
async function openPlan(id) {
  await watchHydration(page);
  await gotoSettled(page, `${base}/t/${id}`);
  await untilHydrated(page);
}
async function approveOnPage(id, effort = null) {
  await openPlan(id);
  return approveLoadedPlan(id, effort);
}
async function approveLoadedPlan(id, effort = null) {
  const form = page.locator("form[data-task-approval]");
  await form.waitFor({ timeout: 15_000 });
  if (effort) {
    await form.locator(".approval-row").filter({ hasText: new RegExp(`build ${effort}\\b`, "i") }).first().waitFor();
    await shot("models-build-approval");
  }
  // A typed password posts the native form (a page load); a one-click approval is sent in place and the page stays.
  const navigated = page.waitForNavigation({ timeout: 30_000 }).then(() => true, () => false);
  await form.locator(".k-slots button.k-btn-primary:visible, button.k-btn-primary:visible").first().click();
  const pop = page.getByRole("dialog", { name: "Confirm with your password" });
  if (await pop.waitFor({ state: "visible", timeout: 3_000 }).then(() => true, () => false)) {
    await pop.locator('input[name="token"]').fill(w.passwords.alex);
    await pop.locator('button[type="submit"]').click();
    await navigated;
  }
  await until(`${id} to be approved`, async () => rows(`SELECT approved_by FROM task_scope WHERE task_id = '${id}'`)[0]?.approved_by != null, { timeoutMs: 30_000, everyMs: 300 }).catch(() => undefined);
  const approved = rows(`SELECT approved_by FROM task_scope WHERE task_id = '${id}'`)[0];
  if (approved?.approved_by !== "alex") throw new Error(`${id} wasn't approved: ${(await page.locator("body").innerText()).slice(0, 300)}`);
}
/** A task has exactly one visible completion, after the evidence and review. */
async function theCompletion(on, id, what = "the completion") {
  const form = on.locator(`form[action="/t/${id}/complete"]`);
  const button = form.locator("button[data-accept-result]");
  await until(`exactly one /complete form (${what})`, async () => (await form.count()) === 1 && await button.isVisible().catch(() => false),
    { timeoutMs: 30_000, everyMs: 200, seen: async () => `${await form.count()} /complete forms` });
  const label = ((await button.textContent()) ?? "").trim();
  if (!(await form.evaluate(node => {
    const panel = document.querySelector("[data-result-view=checks]");
    return node.closest("[data-result-decision]") && panel && (panel.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING);
  }))) throw new Error("completion must follow the result evidence");
  if (label === "Finish task" && await form.locator("[name=accept], [name=note]").count()) throw new Error("Finish task still owes an acceptance");
  return { form, button, place: "decision", label };
}

/** Wait for a task's build to finish with its checks passed; returns the run. */
/** `after`: a build that ended before (a stopped one) is not the answer; wait for a later one. */
async function builtAndChecked(id, timeoutMs = 600_000, after = 0) {
  const seen = () => JSON.stringify(rows(`SELECT t.state, s.approved_at, c.lease_generation, c.runner, c.released_by,
    r.id AS run, r.outcome, r.finished_at, k.status AS check_status, k.exit_code, b.state AS review
    FROM task t JOIN task_ref f ON f.external_id = t.id
    LEFT JOIN task_scope s ON s.task_id = t.id
    LEFT JOIN claim c ON c.task_ref = f.id
    LEFT JOIN run r ON r.task_ref = f.id AND r.role = 'builder'
    LEFT JOIN run_check k ON k.run = r.id LEFT JOIN build_review b ON b.run = r.id
    WHERE t.id = '${id}' ORDER BY c.lease_generation DESC, r.id DESC LIMIT 1`)[0] ?? "task missing");
  const run = await until(`${id} to be built`, async () => { const one = latestBuild(id); return one?.finished_at && one.id > after ? one : null; }, { timeoutMs, everyMs: 5000, seen });
  if (run.outcome !== "built") {
    const all = rows(`SELECT r.id, r.outcome, r.reason FROM run r JOIN task_ref t ON t.id = r.task_ref WHERE t.external_id = '${id}' AND r.role = 'builder' ORDER BY r.id`);
    throw new Error(`${id}'s build ended ${run.outcome}: ${all.map(one => `run ${one.id} ${one.outcome ?? "running"}${one.reason ? ` (${one.reason})` : ""}`).join(", ")}`);
  }
  await until(`${id} to be done`, async () => taskState(id) === "done", { timeoutMs: 180_000, everyMs: 3000, seen });
  // The automatic review settles after the task is done; a page opened before it carries no decision yet.
  await until(`${id}'s review to settle`, async () => rows(`SELECT state FROM build_review WHERE run = ${run.id}`).every(one => one.state !== "pending"), { timeoutMs: 120_000, everyMs: 500, seen });
  return run;
}

/** What a scripted build of the math tasks writes: subtract, then its negative case, then multiply. */
function mathFiles({ negative = false, multiply = false } = {}) {
  return {
    "src/math.js": ["export const add = (a, b) => a + b;", "export const subtract = (a, b) => a - b;", ...(multiply ? ["export const multiply = (a, b) => a * b;"] : []), ""].join("\n"),
    "test/math.test.js": ["import test from 'node:test';", "import assert from 'node:assert/strict';", `import { add, subtract${multiply ? ", multiply" : ""} } from '../src/math.js';`, "",
      "test('adds', () => assert.equal(add(2, 3), 5));", "test('subtracts', () => {", "  assert.equal(subtract(5, 2), 3);", ...(negative ? ["  assert.equal(subtract(2, 5), -3);"] : []), "});",
      ...(multiply ? ["test('multiplies', () => assert.equal(multiply(3, 4), 12));"] : []), ""].join("\n"),
  };
}

let firstTask = null, buildEffort = null, buildRule = null;
await journey("task", SCRIPTED, "File a task in the console; the planner (Claude) drafts its scope; approve it with your password", [], async () => {
  // The planner's scope comes from the title (the scripted provider's default plan); the build adds subtract. Briefs
  // carry random names (worktrees, digests), so each answer matches the exact words of its note.
  if (w.scripted) {
    await watchHydration(page);
    await page.goto(`${base}/settings/models`);
    await untilHydrated(page);
    const editor = page.locator("#models-agent");
    await editor.getByRole("button", { name: "By step", exact: true }).click();
    await editor.locator('[data-model-step="build"] button.step-effort').click();
    const slider = page.getByRole("slider", { name: "Effort" });
    await slider.press("End");
    await page.getByRole("dialog").getByRole("button", { name: "Apply" }).click();
    buildEffort = await editor.locator('[name="build-effort"]').inputValue();
    if (buildEffort !== "max") throw Error(`Expected explicit Max effort, got ${buildEffort}`);
    await saveModels(page, w.passwords.alex);
  }
  [buildRule] = script({ role: "builder", when: [/subtract/], unless: [/subtract\(2, 5\) is -3/, /multiply\(a, b\)/], answer: { files: mathFiles(), conclusion: "Added subtract(a, b) to src/math.js, with a test." } });
  await page.goto(`${base}/chat`);
  await page.click('a[href="/tasks/new"][aria-label="New task"]');
  await page.waitForSelector('form[action="/tasks/add"]');
  // Just the words, as a person types them, with "Read code before planning" on so the planner writes the scope (it is
  // on by default only where a planner was chosen for the project).
  await page.fill('form[action="/tasks/add"] textarea[name="title"]', "Add a subtract function to src/math.js, with a test");
  if (await page.locator('#nt-plan').count() > 0 && !(await page.locator('#nt-plan').isChecked())) await page.locator('#nt-plan').check();
  firstTask = await clickForId(page, "task", page.locator('form[action="/tasks/add"] button.k-send'));
  if (!firstTask) throw new Error(`filing didn't open the task: ${page.url()}`);
  const planned = await plannerDrafted(firstTask, "the planner's scope", ref => ref?.plan === "drafted" && rows(`SELECT 1 FROM task_scope WHERE task_id = '${firstTask}'`).length > 0);
  const scope = rows(`SELECT goal FROM task_scope WHERE task_id = '${firstTask}'`)[0];
  if (!/subtract/i.test(scope.goal)) throw new Error(`the planner's goal: ${scope.goal}`);
  await reviewFromHome(firstTask);
  await approveOnPage(firstTask, buildEffort);
  await shot("task-approved");
  return { task: firstTask, plan: planned.plan, goal: scope.goal.slice(0, 160) };
});

// Scripted journey: Requested and reported model in the run record. The builder receives an
// effort flag, but its init reports only a model. The CLI, native step and web must agree.
async function checkRunModel(id, runId) {
  const run = cli(["task", "show", id]).runs.find(one => one.id === runId);
  const change = run?.modelChange;
  if (!change?.reason || change.requestedModel !== run.model || change.requestedEffort !== buildEffort ||
      change.reportedModel !== "claude-scripted" || "reportedEffort" in change) throw Error("Incorrect request or provider report");
  const steps = await json(`/t/${encodeURIComponent(id)}/steps`);
  const build = steps.cards.find(card => card.key === "build");
  if (build.runs[0] !== runId || build.agent.modelChange !== change.line) throw Error("Build step shows a different run or model");
  const record = page.locator("[data-task-outcome] #run-record").first();
  const summary = record.locator("summary");
  const original = page.viewportSize();
  await summary.click();
  try {
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await page.setViewportSize({ width, height });
      const agent = record.locator("dd").filter({ hasText: change.line });
      await agent.waitFor();
      const text = await agent.innerText();
      if (![run.model, change.reportedModel, buildEffort, change.reason].every(part => text.includes(part))) throw Error("Incomplete model comparison");
      if (await agent.evaluate(el => el.scrollWidth > el.clientWidth || document.documentElement.scrollWidth > innerWidth)) throw Error("Run record overflows");
      await agent.scrollIntoViewIfNeeded();
      await shot(`scripted-run-model-${width}`);
    }
  } finally {
    if (original) await page.setViewportSize(original);
    await summary.click();
  }
}

await journey("task", SCRIPTED, "Claude builds it, the project's checks pass, and the result shows what changed on the task's own page; mark it complete", ["File a task in the console; the planner (Claude) drafts its scope; approve it with your password"], async () => {
  const run = await builtAndChecked(firstTask);
  if (w.scripted) {
    const { inspectResultProof } = await import("./result-proof-journey.mjs");
    try { await inspectResultProof(w, await alexPhone("dark"), firstTask, run.id); }
    finally { await putPhoneDown(); }
    const call = w.provider.journal().find(entry => entry.role === "builder" && entry.rule === buildRule);
    if (!call || call.provider !== "claude" || call.effort !== buildEffort) throw Error(`The scripted builder received --effort ${call?.effort ?? "(missing)"}, expected ${buildEffort}`);
  }
  const diff = execFileSync("git", ["-C", repo, "diff", "main", `refs/heads/${rows(`SELECT branch FROM run WHERE id = ${run.id}`)[0].branch}`, "--", "src/math.js"], { encoding: "utf8" });
  if (!/subtract/.test(diff)) throw new Error(`the build's branch doesn't add subtract: ${diff.slice(0, 300)}`);
  // One task view, outcome first (one-workspace plan S1): the result leads the task's own page — its status, then the
  // result — the one thing that waits on the person; the steps that got it there fold under "Plan and steps".
  await page.goto(`${base}/t/${encodeURIComponent(firstTask)}`);
  const opened = page.url();
  await until("the result, leading the page", async () => await page.locator('[data-task-outcome] [data-result-panel]').count() > 0, { timeoutMs: 10_000, everyMs: 200 });
  if (new URL(page.url()).pathname !== new URL(opened).pathname) throw new Error(`the result left the task page: ${page.url()}`);
  if ((await page.locator("[data-task-steps] details").first().getAttribute("open")) !== null) throw new Error("the steps are open ahead of the result");
  const panel = page.locator('[data-task-outcome] [data-result-panel]').first();
  await panel.waitFor({ timeout: 20_000 });
  // One vocabulary (docs/plans/plain-toolroll.md P1.1): the task page's own words say "plan", never scope, a digest or "signs".
  const said = await page.locator("body").innerText();
  const internal = /\b(?:scope|signs|sealed|binds|digest)\b|\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{12,64}\b/i.exec(said);
  if (internal !== null) throw new Error(`the task page says "${internal[0]}": …${said.slice(Math.max(0, internal.index - 80), internal.index + 40)}…`);
  // How it ran: one line in the result's record — its time and tokens as recorded (docs/plans/run-efficiency.md).
  const ran = await page.locator('[data-task-outcome] #how-it-ran summary').first().innerText();
  if (!/tokens in/.test(ran) || !/ out/.test(ran)) throw new Error(`How it ran says: ${ran.slice(0, 200)}`);
  // What a person sees: checks passed (the task's header says it once), and the decision after the evidence says what
  // accepting does: plain Accept once the person's own checks are answered, since the machine's saved requirement list
  // is on record and every requirement is met (never "Accept without checks" when the checks passed).
  const layout = await page.locator("[data-task-outcome]").evaluate(outcome => {
    const rect = selector => document.querySelector(selector).getBoundingClientRect();
    const title = rect(".so-task-page h1"), tools = rect(".so-task-tools");
    const check = outcome.querySelector("[data-status-detail=checks] a");
    const key = check.closest("dd").previousElementSibling.getBoundingClientRect(), value = check.getBoundingClientRect();
    return { phone: matchMedia("(max-width: 760px)").matches, titleClear: title.bottom <= tools.top,
      tabsVisible: rect("[data-result-tab=summary]").bottom <= innerHeight, warnings: !!outcome.querySelector("[data-result-warnings]"),
      sideBySide: key.right <= value.left, tap: value.height };
  });
  if (!layout.titleClear || (!layout.tabsVisible && !layout.warnings)) throw new Error(`Result header: ${JSON.stringify(layout)}`);
  if (layout.phone && (!layout.sideBySide || layout.tap < 44)) throw new Error(`Phone check fact: ${JSON.stringify(layout)}`);
  if (w.scripted) await checkRunModel(firstTask, run.id);
  const status = (await page.locator('[data-task-outcome] [data-task-status] [data-status-detail="checks"]').first().textContent()) ?? "";
  if (!/Passed/.test(status)) throw new Error(`the task's checks say: ${status.slice(0, 200)}`);
  const checks = "passed";
  // A requirement the planner left for a person: each Looks right counts at once, and Accept waits on them.
  const mine = await page.locator("[data-check-item] button[data-looks-right]").all();
  // While one of yours waits, the status box never offers the completion yet.
  if (mine.length > 0 && (await page.locator(`[data-task-status] form[action="/t/${firstTask}/complete"]`).count()) !== 0) throw new Error("the status box offered the completion before your own check was answered");
  for (const looks of mine) await looks.click();
  const completion = await theCompletion(page, firstTask, "after your checks");
  const decision = await page.locator("[data-result-decision]").first().innerText();
  const expected = (await completion.form.locator("[name=accept]").count()) ? "Accept result" : "Finish task";
  if (completion.label !== expected || !/Finishes the task/.test(decision)) throw new Error(`the decision says: ${decision.slice(0, 200)}`);
  if (mine.length > 0 && expected === "Finish task") throw new Error("your check requires an explicit acceptance");
  await page.locator('a[data-result-tab="changes"]').click();
  await until("the changed files", async () => /src\/math\.js/.test(await page.locator("body").innerText()), { timeoutMs: 10_000, everyMs: 500 });
  await shot("result-changes");
  // Accept result: one request accepts and completes it; no Finish task follows.
  const posts = [];
  const counted = request => { if (request.method() === "POST") posts.push(new URL(request.url()).pathname); };
  page.on("request", counted);
  await completion.button.click();
  await page.waitForURL(url => url.pathname === `/t/${firstTask}` && url.searchParams.get("tab") === "result");
  page.off("request", counted);
  if (posts.length !== 1 || posts[0] !== `/t/${firstTask}/complete`) throw new Error(`accepting took ${posts.length} requests: ${posts.join(", ")}`);
  // Back on the task's own Result tab, which now reads complete.
  if (!/\/t\/[^?]+\?(?:.*&)?tab=result/.test(page.url())) throw new Error(`accepting didn't come back to the task's Result tab: ${page.url()}`);
  await until("the task to read complete", async () => (await page.locator('[data-task-status][data-work-status="assignment-complete"]').count()) > 0, { timeoutMs: 15_000, everyMs: 500 });
  const ledger = rows(`SELECT action, source FROM action_ledger WHERE task_id = '${firstTask}' AND action = 'assignment handoff checked'`);
  if (ledger.length !== 1) throw new Error(`the ledger has ${ledger.length} completion rows`);
  return { run: run.id, checks, completedFrom: { place: completion.place, label: completion.label, yourChecks: mine.length } };
});

/** On a result (its task page's Result section), send the work back with a note; returns the new revision's id once the planner has updated its plan. */
async function sendBack(id, note) {
  const run = latestBuild(id);
  await page.goto(`${base}/t/${encodeURIComponent(id)}?tab=result&run=${run.id}`);
  // A completion can also record acceptance in the same post.
  const verbs = await page.locator("[data-result-acts] [data-act]").allInnerTexts();
  if (verbs.some(one => !/^(Finish task|Accept( result| anyway| without checks| without your check)?|Send back|Retry|Check again)$/.test(one.trim()))) throw new Error(`the result's acts say: ${verbs.join(" · ")}`);
  await page.locator('a[href="#request-changes"]').first().click();
  const box = page.locator('#comment-form textarea[name="note"]');
  await box.waitFor({ timeout: 10_000 });
  await box.fill(note);
  const child = await sendBackRevision(page, id);
  if (!child || child === id) throw new Error(`no revision was made: ${page.url()}`);
  if (refOf(child)?.plan !== "requested" && refOf(child)?.plan !== "drafted") throw new Error(`the revision wasn't sent to the planner: plan ${refOf(child)?.plan}`);
  // The page the request lands on: its steps are back at Plan, and (while the planner is still at it) the Plan row
  // says the plan is being updated with the notes.
  const step = await page.locator('.k-steprows .k-steprow[aria-current="step"]').first().getAttribute("data-step-row", { timeout: 10_000 }).catch(() => null);
  if (step !== "plan") throw new Error(`the revision's steps aren't at Plan: ${step}`);
  if (refOf(child)?.plan === "requested") {
    const said = await page.locator('.k-steprows .k-steprow[data-step-row="plan"]').innerText();
    if (!/Updating the plan/.test(said) && refOf(child)?.plan === "requested") throw new Error(`the revision's Plan row doesn't say the plan is being updated: ${said.slice(0, 300)}`);
  }
  await plannerDrafted(child, "the planner's updated plan");
  // The open page reloads itself with the finished plan. Going anywhere before that would race its reload.
  // What it comes back as (the plan to approve, or its steps) differs, so only the old state has to be gone.
  await page.waitForFunction(() => document.readyState === "complete"
    && !/Updating the plan/.test(document.querySelector('.k-steprows .k-steprow[data-step-row="plan"]')?.textContent ?? ""), null, { timeout: 30_000 });
  return child;
}
const branchFile = (runId, file) => execFileSync("git", ["-C", repo, "show", `refs/heads/${rows(`SELECT branch FROM run WHERE id = ${runId}`)[0].branch}:${file}`], { encoding: "utf8" });

await journey("task", SCRIPTED, "Send it back with a note: the revision is approved again and rebuilt with the fix", ["Claude builds it, the project's checks pass, and the result shows what changed on the task's own page; mark it complete"], async () => {
  script(
    { role: "planner", when: [/subtract\(2, 5\) is -3/], unless: [/Also add multiply/], answer: { plan: { goal: "Add a subtract function to src/math.js, with a test that also checks a negative result: subtract(2, 5) is -3.", amendment: "The note asks the test to check a negative result." } } },
    { role: "builder", when: [/subtract\(2, 5\) is -3/], unless: [/multiply\(a, b\)/], answer: { files: mathFiles({ negative: true }), conclusion: "The subtract test also checks subtract(2, 5) is -3." } },
  );
  const revision = await sendBack(firstTask, "The subtract test should also check a negative result: subtract(2, 5) is -3.");
  await approveOnPage(revision);
  const built = await builtAndChecked(revision);
  const test = branchFile(built.id, "test/math.test.js");
  if (!/-3/.test(test)) throw new Error(`the revision's test doesn't check -3: ${test.slice(0, 400)}`);
  return { revision, run: built.id };
});

await journey("task", SCRIPTED, "Send it back asking for more than the plan allows: the planner adds it, you approve the change, and it's built", ["Send it back with a note: the revision is approved again and rebuilt with the fix"], async () => {
  script(
    { role: "planner", when: [/Also add multiply/], answer: { plan: {
      goal: "Add subtract to src/math.js, with a test that also checks subtract(2, 5) is -3, and add multiply(a, b) with its own test.",
      acceptance: [{ id: "c1", statement: "subtract(a, b) works, and its test checks subtract(2, 5) is -3", evidence: ["check"], how: null }, { id: "c2", statement: "multiply(a, b) returns a times b, with its own test", evidence: ["check"], how: null }],
      amendment: "The note asks for multiply(a, b) as well, which the earlier contract left out: added it with a criterion of its own." } } },
    { role: "builder", when: [/multiply\(a, b\)/], answer: { files: mathFiles({ negative: true, multiply: true }), conclusion: "Added multiply(a, b) with its own test; subtract stays." } },
  );
  const done = rows(`SELECT t.external_id AS id FROM task_ref t WHERE t.revision_of = '${firstTask}' ORDER BY t.id DESC LIMIT 1`)[0]?.id;
  const child = await sendBack(done, "Also add multiply(a, b), with its own test.");
  const scope = rows(`SELECT goal, acceptance_json FROM task_scope WHERE task_id = '${child}'`)[0];
  if (!/multiply/i.test(`${scope.goal}\n${scope.acceptance_json}`)) throw new Error(`the updated plan leaves multiply out: ${scope.goal.slice(0, 300)}`);
  // What a person reviews: the change to the plan and why, on desktop and on a phone.
  await gotoSettled(page, `${base}/t/${child}`);
  const review = page.locator("summary", { hasText: /Approve plan|Review plan|Updated approval terms/ }).first();
  if (await review.count() > 0) await review.click();
  const amended = page.locator("#contract-amendment");
  await amended.waitFor({ timeout: 15_000 });
  const reason = await amended.innerText();
  await amended.scrollIntoViewIfNeeded();
  await shot("plan-amended");
  const onPhone = await alexPhone("dark");
  await onPhone.goto(`${base}/t/${child}`);
  const phoneReview = onPhone.locator("summary", { hasText: /Approve plan|Review plan|Updated approval terms/ }).first();
  if (await phoneReview.count() > 0) await phoneReview.click();
  await onPhone.locator("#contract-amendment").scrollIntoViewIfNeeded();
  await onPhone.screenshot({ path: join(w.out, "plan-amended-phone.png") });
  const wide = await onPhone.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  await putPhoneDown();
  if (wide) throw new Error("the phone page scrolls sideways");
  await approveOnPage(child);
  const built = await builtAndChecked(child);
  const source = branchFile(built.id, "src/math.js");
  if (!/multiply/.test(source) || !/subtract/.test(source)) throw new Error(`the build doesn't keep subtract and add multiply: ${source.slice(0, 300)}`);
  return { revision: child, change: reason.replace(/\s+/g, " ").slice(0, 240), run: built.id };
});

/** Press a key with nothing focused (shortcuts sleep in text fields). */
async function pressKey(key) {
  // The keyboard handler loads after the first render, including on a full navigation.
  await untilHydrated(page);
  await page.locator("html[data-shortcuts-ready]").waitFor({ state: "attached" });
  await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
  await page.keyboard.press(key);
}

/** Keep listening until the next page is ready, including requests made during navigation. */
async function observePosts(action) {
  const posts = [];
  const counted = request => { if (request.method() === "POST") posts.push(new URL(request.url()).pathname); };
  page.on("request", counted);
  try { await action(); } finally { page.off("request", counted); }
  return posts;
}

await journey("task", SCRIPTED, "Keyboard only: n opens New task, a sleeps on the password page, and a presses Accept", ["File a task in the console; the planner (Claude) drafts its scope; approve it with your password"], async () => {
  script({ role: "builder", when: [/greet/], answer: { files: {
    "src/greet.js": "export const greet = name => `Hello, ${name}`;\n",
    "test/greet.test.js": ["import test from 'node:test';", "import assert from 'node:assert/strict';", "import { greet } from '../src/greet.js';", "", "test('greets', () => assert.equal(greet('Ada'), 'Hello, Ada'));", ""].join("\n"),
  }, conclusion: "Added greet(name) to src/greet.js, with a test." } });
  // ? lists the shortcuts from the one table; Escape closes it.
  await watchHydration(page);
  await gotoSettled(page, `${base}/tasks`);
  await pressKey("Shift+?");
  const list = await page.locator(".kbd-help").innerText();
  if (!/Approve or Accept/.test(list) || !/Send back/.test(list) || !/Retry/.test(list)) throw new Error(`the shortcuts list says: ${list.slice(0, 300)}`);
  await page.keyboard.press("Escape");
  // A press key with no such button on the page presses nothing.
  const nothing = await observePosts(async () => {
    for (const key of ["a", "r", "b"]) await pressKey(key);
    await Promise.all([page.waitForURL(/\/tasks\/new/), pressKey("n")]);
  });
  if (nothing.length > 0) throw new Error(`a key with no button posted: ${nothing.join(", ")}`);
  await page.fill('form[action="/tasks/add"] textarea[name="title"]', "Add a greet function to src/greet.js, with a test");
  const id = await clickForId(page, "task", page.locator('form[action="/tasks/add"] button.k-send'));
  if (!id) throw new Error(`filing didn't open the task: ${page.url()}`);
  await plannerDrafted(id, "the planner's plan", ref => ref?.plan === "drafted" && rows(`SELECT 1 FROM task_scope WHERE task_id = '${id}'`).length > 0);
  await watchHydration(page);
  await gotoSettled(page, `${base}/t/${id}`);
  await page.locator("form[data-task-approval]").waitFor({ timeout: 15_000 });
  // Wait for the approval workspace too. A shortcut must never submit the password form.
  const first = await observePosts(async () => {
    await pressKey("a");
    await openPlan(id);
  });
  if (first.length > 0) throw new Error(`a posted on a password page: ${first.join(", ")}`);
  await approveLoadedPlan(id);
  await builtAndChecked(id);
  await watchHydration(page);
  await gotoSettled(page, `${base}/t/${encodeURIComponent(id)}?tab=result`);
  await untilHydrated(page);
  await page.locator("[data-result-panel]").first().waitFor({ timeout: 20_000 });
  for (const looks of await page.locator("[data-check-item] button[data-looks-right]").all()) await looks.click();
  // a: presses the one completion (Finish task or Accept result), one request.
  await theCompletion(page, id, "before pressing a");
  const posts = await observePosts(async () => {
    await Promise.all([page.waitForNavigation({ timeout: 30_000 }), pressKey("a")]);
    await until("the task to read complete", async () => (await page.locator('[data-task-status][data-work-status="assignment-complete"]').count()) > 0, { timeoutMs: 15_000, everyMs: 500 });
  });
  if (posts.length !== 1 || posts[0] !== `/t/${id}/complete`) throw new Error(`a on the result posted: ${posts.join(", ") || "nothing"}`);
  return { task: id };
});

await journey("builds", REAL_MODEL, "A build stops to ask a question the plan leaves open; you answer on the decision page and it carries on", [], async () => {
  // Carrying on resumes Claude's saved session, which Claude keeps in the person's home; inside the plane's macOS check
  // fence that home is read-only, so the first run's session is never saved. It runs everywhere else.
  if (insideFence()) throw new Skip("inside the plane's macOS check fence Claude can't save the session a resumed build needs");
  const id = "round";
  cli(["task", "add", "Add a round2 function", "--id", id, "--repo", repo, ...auth]);
  cli(["task", "scope", id, "--goal", "Add round2(x) to src/math.js (round to 2 decimal places) with a test in test/math.test.js. Whether an exact half rounds up or to the nearest even digit is the operator's call and is not decided yet: before writing any code, stop and ask the operator with two options (half up, half to even), then build what they choose.", "--acceptance", "round2 follows the operator's answer, with a test|check", ...auth]);
  const shown = cli(["task", "show", id]);
  const digest = shown.scope.digest;
  cli(["task", "approve", id, "--yes", "--digest", digest, "--terms", shown.approvalTerms, ...auth]);
  const asked = await until("the builder's question", async () => rows(`SELECT d.id, d.question, d.run FROM decision d JOIN run r ON r.id = d.run JOIN task_ref t ON t.id = r.task_ref WHERE t.external_id = '${id}' AND d.state = 'open'`)[0], { timeoutMs: 600_000, everyMs: 5000 });
  await page.goto(`${base}/d/${asked.id}`);
  // The answer box: one choice per option (the recommended one picked), then Answer.
  const form = page.locator(`form#answer-form[action="/d/${asked.id}/answer"]`);
  const options = form.locator('label:has(input[name="choice"])');
  await options.first().waitFor({ timeout: 15_000 });
  const labels = await options.allInnerTexts();
  const pick = labels.findIndex(one => /even/i.test(one));
  if (pick < 0) throw new Error(`no half-to-even option: ${labels.join(" | ")}`);
  await options.nth(pick).locator('input[name="choice"]').check();
  await shot("decision");
  await Promise.all([page.waitForNavigation(), form.locator('button[type="submit"]:has-text("Answer")').first().click()]);
  const answered = rows(`SELECT state, answered_by, answered_via FROM decision WHERE id = ${asked.id}`)[0];
  if (answered?.state !== "answered" || answered.answered_by !== "alex" || answered.answered_via !== "web") throw new Error(`the answer wasn't recorded: ${JSON.stringify(answered)}`);
  // The answer admits a fresh build; the parked one stays in the history.
  await until("the build after the answer", async () => (latestBuild(id)?.id ?? 0) > asked.run, { timeoutMs: 180_000, everyMs: 3000 });
  const built = await builtAndChecked(id);
  const source = branchFile(built.id, "src/math.js");
  if (!/round2/.test(source)) throw new Error(`the build doesn't add round2: ${source.slice(0, 300)}`);
  return { question: asked.question.slice(0, 160), answer: labels[pick].trim(), run: built.id };
});

const watchPlan = active => ({ tool: "TodoWrite", input: { todos: ["Reproduce the delay", "Check the refresh test", "Fix the timer", "Verify the change"].map((content, i) => ({
  content, status: i < active - 1 ? "completed" : i === active - 1 ? "in_progress" : "pending",
})) } });
const watchCommand = { tool: "Bash", input: { command: "echo hidden-watch-input" }, result: "ok", ok: true };

// Only this scripted world can advance the stall clock. The installed worker has no switch.
async function watchPulse(run, stallMs) {
  if (!w.scripted || w.db !== join(w.root, "state", "orders.db")) throw new Error("Expected the scripted world");
  const { openStore } = await import("../dist/store.js");
  const { pulseAgentBoard } = await import("../dist/agent-pulse.js");
  const { markStuck, agentNowForRun, STUCK_AFTER_MS, TOOL_STUCK_AFTER_MS } = await import("../dist/agent-board.js");
  const store = openStore(w.db);
  try {
    const { worktree, attempt_key: attemptKey } = store.handle.prepare("SELECT worktree, attempt_key FROM run WHERE id = ?").get(run);
    const name = readdirSync(worktree).find(file => /^STANDING-ORDERS-STATUS-[a-f0-9]{16}\.jsonl$/.test(file));
    pulseAgentBoard(store, { run, attemptKey, root: join(w.state, "evidence"), worktree,
      status: name ? join(worktree, name) : null, looking: true, base: null,
      // The worker's own recorder saves the plan. A second writer here would make it retire, and hide a save it missed.
      flush: () => {} }, new Date());
    if (stallMs !== undefined) {
      const limit = agentNowForRun(store, run, attemptKey)?.toolAt ? TOOL_STUCK_AFTER_MS : STUCK_AFTER_MS;
      markStuck(store, run, attemptKey, new Date(Date.now() + limit - stallMs));
    }
  } finally { store.close(); }
}

async function watchBuild(id, stream, inspect) {
  const release = stage => writeFileSync(join(w.provider.dir, `release-${id}-${stage}`), "");
  const stages = [...stream, { hold: "end" }];
  script({ role: "builder", when: [new RegExp(id)], answer: {
    stream: stages.map(event => event.hold ? { hold: `${id}-${event.hold}` } : event),
    conclusion: "Checked the refresh timer.",
  } });
  cli(["task", "add", "Check the refresh timer", "--id", id, "--repo", repo, ...auth]);
  cli(["task", "scope", id, "--goal", `Check the refresh timer for ${id}.`, "--acceptance", "Timer checked|check", ...auth]);
  const shown = cli(["task", "show", id]);
  cli(["task", "approve", id, "--yes", "--digest", shown.scope.digest, "--terms", shown.approvalTerms, ...auth]);
  try {
    const run = await until("the scripted stream", () => {
      const build = latestBuild(id);
      if (build?.finished_at) throw new Error("The build finished before the stream was inspected");
      return build && rows(`SELECT * FROM run_activity WHERE run = ${build.id} AND kind = 'command'`).length ? build.id : null;
    }, { timeoutMs: 30000 });
    await watchPulse(run);
    return await inspect(run, release);
  } finally {
    for (const event of stages) if (event.hold) release(event.hold);
  }
}

async function watchScreens(id, run, expected, active, expectedSummary) {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme: width === 390 ? "dark" : "light", reducedMotion: "reduce" });
    for (const [path, selector] of [["/agents?view=live", `[data-live-tile="${run}"] [data-live-now]`], ["/t/" + id, "[data-task-status] [data-activity]"]]) {
      await page.goto(base + path);
      const line = page.locator(selector).first();
      await line.waitFor();
      const text = await line.innerText();
      if (!expected.test(text) || text.length > 140 || !/(just now|ago)$/.test(text) || /hidden-watch-input|Work in progress|^Working$/.test(text)) throw new Error(path + " " + text);
      if (path.startsWith("/t/")) {
        const bare = page.getByText(/^(?:Working|Building)(?:\.{1,3}|…)?$/i).filter({ visible: true });
        const matches = await bare.evaluateAll(elements => elements.map(el => {
          let owner = el;
          while (owner && !Object.keys(owner.dataset).length) owner = owner.parentElement;
          const { x, y, width, height } = el.getBoundingClientRect();
          const data = owner?.getAttributeNames().filter(key => key.startsWith("data-")).map(key => [key, owner.getAttribute(key)]);
          return { tag: el.localName, class: el.getAttribute("class"), text: el.textContent.trim(), data, x, y, width, height };
        }));
        if (matches.length) throw new Error("Bare task status at " + width + " " + JSON.stringify(matches));
        if (await page.locator("[data-activity]:visible").count() !== 1) throw new Error("Expected one task activity line");
      } else {
        const ended = page.locator('[data-live-state="done"] [data-live-plan]');
        if (await ended.locator('[data-plan-state="active"]').count()) throw new Error("Active item on a finished tile");
      }
      if (await line.evaluate(el => el.scrollWidth > el.clientWidth + 1)) throw new Error("Clipped status at " + width);
      const plan = line.locator("xpath=ancestor::*[@data-live-tile or @data-task-status][1]").locator("[data-live-plan]");
      if (active) {
        const onTask = path.startsWith("/t/");
        if ((await plan.getAttribute("open") !== null) !== onTask) throw new Error("The plan starts open on a task and closed on a tile");
        const summary = plan.locator("summary");
        if (!/ · item \d+ of \d+ · /.test(text) || !(await summary.innerText()).replace(/\s+/g, " ").includes(expectedSummary)) throw new Error(await summary.innerText());
        if (!onTask) await summary.click();
        const aligned = await plan.locator("li > span:last-child").evaluateAll(rows => new Set(rows.map(row => row.getBoundingClientRect().left)).size === 1);
        if (!aligned) throw new Error("Plan items misaligned at " + width);
        const current = plan.locator('[data-plan-state="active"]');
        if (!(await current.innerText()).includes(active) || await plan.locator('[data-plan-segment="done"]').count() !== Number(expectedSummary.match(/\d+/)[0])) throw new Error(await plan.innerText());
      } else if (await plan.count()) throw new Error("Unexpected plan for " + id);
      await shot(`${id}-${width}-${path.startsWith("/t/") ? "task" : "tile"}`);
    }
  }
}

await journey("watch", SCRIPTED, "The Now line names the active plan item", [], async () =>
  watchBuild("watch-plan", [watchPlan(2), { status: JSON.stringify({ status: "working", intent: "Checking whether the flake is timing-related", item: 2 }) }, watchCommand], async run => {
    await watchScreens("watch-plan", run, /^Checking whether the flake is timing-related · item 2 of 4 · /, "Check the refresh test", "1 of 4 done");
  }));

await journey("watch", SCRIPTED, "A blocker reaches the tile, task and push preview", [], async () =>
  watchBuild("watch-blocked", [{ status: JSON.stringify({ status: "blocked", on: "credential", note: "waiting on CI token" }) }, watchCommand], async run => {
    await watchScreens("watch-blocked", run, /Blocked: waiting on CI token/);
    const { openStore } = await import("../dist/store.js");
    const { runAlertOf } = await import("../dist/companion/push.js");
    const { ApnsSender } = await import("../dist/apns-push.js");
    const store = openStore(w.db);
    const bodies = [];
    try {
      const sender = new ApnsSender({
        config: { teamId: "TESTTEAM01", keyId: "TESTKEY001", bundleId: "test.watch", showTitles: true,
          privateKeyPem: generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }) },
        transport: async request => {
          bodies.push(JSON.parse(request.body).aps.alert.body);
          return { status: 200, apnsId: "watch", reason: null };
        },
      });
      for (const row of store.handle.prepare("SELECT id FROM notification WHERE source_run=?").all(run)) {
        const alert = runAlertOf(store, store.notificationById(row.id), new Date());
        if (alert) await sender.sendAlert("a".repeat(64), { notificationId: String(row.id), ...alert });
      }
    } finally { store.close(); }
    if (!bodies.some(body => body.startsWith("Blocked: waiting on CI token · ")) || bodies.some(body => /Work in progress/.test(body))) throw new Error(JSON.stringify(bodies));
    return { bodies };
  }));

await journey("watch", SCRIPTED, "CPU and memory follow a running agent", [], async () =>
  watchBuild("watch-usage", [watchPlan(2), { status: JSON.stringify({ status: "working", intent: "Checking whether the refresh timer still runs after the last viewer leaves", item: 2 }) }, watchCommand], async (run, release) => {
    const pane = cli(["peek", String(run)]).runs[0];
    if (pane?.runId !== run || !Number.isFinite(pane.cpuPercent) || pane.cpuPercent < 0 || !(pane.rssBytes > 0)) throw new Error("Missing peek --json usage");
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme: width === 390 ? "dark" : "light", reducedMotion: "reduce" });
      await page.goto(base + "/agents?view=live");
      const usage = page.locator(`[data-live-tile="${run}"] [data-live-usage]`);
      await usage.waitFor();
      if (!/^\d+\.\d% CPU\s+\d+ MB$/.test(await usage.innerText()) ||
          await usage.evaluate(el => el.scrollWidth > el.clientWidth + 1 || el.getBoundingClientRect().right > innerWidth)) throw new Error("Unreadable usage at " + width);
      await shot(`watch-usage-${width}`);
      // An older console can still supply the run without either measurement.
      const plain = route => route.continue({ url: base + "/agents/live" });
      const sampled = /\/agents\/live\?usage=1$/;
      await page.route(sampled, plain);
      try {
        await page.reload();
        await page.locator(`[data-live-tile="${run}"] [data-live-now]`).first().waitFor();
        if (await usage.count()) throw new Error("Usage shown without a reading");
      } finally { await page.unroute(sampled, plain); }
      await page.reload();
      await usage.waitFor();
    }
    release("end");
    await until("the agent to finish", () => latestBuild("watch-usage")?.finished_at);
    const tile = page.locator(`[data-live-tile="${run}"]:not([data-live-state="working"])`);
    await tile.waitFor();
    if (await tile.locator("[data-live-usage]").count() || cli(["peek", String(run)]).runs.length) throw new Error("Usage survived the run");
    return { run };
  }));

await journey("watch", SCRIPTED, "A builder command reaches the live tile", [], async () =>
  watchBuild("watch-command", [watchPlan(0), watchCommand], async run => {
    await page.goto(base + "/agents?view=live");
    const line = page.locator(`[data-live-tile="${run}"] [data-live-now]`).first();
    await line.filter({ hasText: "Ran a command" }).waitFor();
    return { run, line: await line.innerText() };
  }));

await journey("watch", SCRIPTED, "The plan follows the end of a long run", [], async () =>
  watchBuild("watch-long", [watchPlan(1), ...Array.from({ length: 100 }, () => ({ say: "Timing sample. ".repeat(65) })), watchPlan(3), watchCommand], async run => {
    const bytes = readFileSync(join(w.state, "evidence", "live", run + ".jsonl")).length;
    if (bytes <= 80 * 1024) throw new Error("The stream did not cross the first window");
    const overview = await json("/api/tasks/watch-long/overview");
    if (overview.checklist?.items[2]?.status !== "active" || overview.checklist.items[0].status !== "done") throw new Error(JSON.stringify(overview.checklist));
    await watchScreens("watch-long", run, /Fix the timer.*3 of 4/, "Fix the timer", "2 of 4 done");
    return { run, bytes, active: overview.checklist.items[2].text };
  }));

await journey("watch", SCRIPTED, "Plan ticks survive a rewrite and result-only task ids", [], async () => {
  const rewrite = watchPlan(3);
  rewrite.input.todos[2].content = "Replace the clock";
  const create = subject => ({ tool: "TaskCreate", input: { subject }, result: "Task #" + (subject === "Check the delay" ? 9 : 23) + " created successfully" });
  const update = (taskId, status) => ({ tool: "TaskUpdate", input: { taskId, status } });
  for (const { id, first, next, before, after } of [
    { id: "watch-rewrite", first: [watchPlan(2)], next: [rewrite], before: "Check the refresh test", after: "Replace the clock" },
    { id: "watch-ids", first: [create("Check the delay"), create("Check the clock"), update("9", "in_progress")],
      next: [update("9", "completed"), update("23", "in_progress")], before: "Check the delay", after: "Check the clock" },
  ]) {
    await watchBuild(id, [...first, watchCommand, { hold: "advance" }, ...next, { say: "Plan revised" }, { hold: "finish" }, id === "watch-ids" ? update("23", "completed") : watchPlan(5)], async (run, release) => {
      const overview = await json("/api/tasks/" + id + "/overview");
      if (overview.checklist?.items.find(item => item.status === "active")?.text !== before) throw new Error(JSON.stringify(overview.checklist));
      await page.goto(base + "/agents?view=live");
      const plan = page.locator(`[data-live-tile="${run}"] [data-live-plan]`);
      await plan.locator("summary").click();
      const active = plan.locator('[data-plan-state="active"]');
      await active.filter({ hasText: before }).waitFor();
      release("advance");
      await until("the revised plan", () => readFileSync(join(w.state, "evidence", "live", run + ".jsonl"), "utf8").includes("Plan revised"));
      await watchPulse(run);
      await active.filter({ hasText: after }).waitFor();
      await plan.locator('[data-plan-state="done"]').filter({ hasText: before }).waitFor();
      await watchScreens(id, run, new RegExp(after + (id === "watch-ids" ? ".*2 of 2" : ".*3 of 4")), after,
        id === "watch-ids" ? "1 of 2 done" : "2 of 4 done");
      release("finish");
      // Leave the task open. A reload would hide a missing plan-only refresh.
      const total = id === "watch-ids" ? 2 : 4;
      await page.locator("[data-live-plan] summary").filter({ hasText: `${total} of ${total} done` }).waitFor();
    });
  }
});

await journey("watch", SCRIPTED, "Grok reads the same plan without command text", [], async () => {
  const id = "watch-grok";
  const plan = watchPlan(2);
  plan.input.todos[3].content = watchCommand.input.command;
  await watchBuild(id, [plan, { status: JSON.stringify({ status: "working", intent: watchCommand.input.command }) }, watchCommand], async run => {
    cli(["grok", "connect", ...auth]);
    try {
      const shown = cli(["task", "show", id, "--as", "grok"]);
      const engine = await json("/engine/tasks/" + id + "/overview");
      for (const answer of [shown, engine]) {
        if (answer.now?.state !== "running" || !answer.now.reason.code || answer.now.plan?.index !== 2 ||
          answer.now.plan.summary !== "Plan · 1 of 4 done" || !answer.now.text.includes("Check the refresh test") || JSON.stringify(answer).includes("hidden-watch-input")) throw new Error("Missing or unsafe Now snapshot");
      }
      await watchScreens(id, run, /Check the refresh test.*2 of 4/, "Check the refresh test", "1 of 4 done");
    } finally { cli(["grok", "disconnect", ...auth]); }
  });
});

await journey("stop", SCRIPTED, "Stop a build while it runs, then resume it with your password; it finishes", [], async () => {
  const id = "divide";
  // The first build runs until it is stopped; the resumed one finishes.
  const [slowRule] = script(
    { role: "builder", when: [/divide/], times: 1, answer: { delayMs: 15 * 60_000 } },
    { role: "builder", when: [/divide/], answer: { files: {
      "src/math.js": "export const add = (a, b) => a + b;\nexport const divide = (a, b) => { if (b === 0) throw new Error('division by zero'); return a / b; };\n",
      "test/math.test.js": "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add, divide } from '../src/math.js';\n\ntest('adds', () => assert.equal(add(2, 3), 5));\ntest('divides', () => assert.equal(divide(6, 3), 2));\ntest('refuses zero', () => assert.throws(() => divide(1, 0)));\n",
    }, conclusion: "Added divide(a, b), which throws on zero, with tests for both." } },
  );
  cli(["task", "add", "Add a divide function", "--id", id, "--repo", repo, ...auth]);
  cli(["task", "scope", id, "--goal", "Add divide(a, b) to src/math.js, throwing on division by zero, with tests for both in test/math.test.js.", "--acceptance", "divide works and refuses zero|check", ...auth]);
  const shown = cli(["task", "show", id]);
  const digest = shown.scope.digest;
  cli(["task", "approve", id, "--yes", "--digest", digest, "--terms", shown.approvalTerms, ...auth]);
  // Running means its agent has started (a stop before that is a different case: nothing ran yet). Every launch now
  // checks the protected storage folders first, so the run's row comes a moment before its agent does.
  const running = await until("the build's agent to start", async () => {
    const one = latestBuild(id);
    return one && !one.finished_at && rows(`SELECT provider_started_at FROM run WHERE id = ${one.id}`)[0]?.provider_started_at ? one : null;
  }, { timeoutMs: 180_000, everyMs: 250 });
  // ...and has taken its first (slow) answer: the start is stamped just before the spawn, and an agent stopped before
  // it claims that answer would leave it for the resumed build. Bounded: a claim kept in a spool is not looked for.
  if (slowRule !== undefined) await until("the build's agent to take its first answer", async () => existsSync(join(w.root, "provider", "used", `${slowRule}-0`)), { timeoutMs: 15_000, everyMs: 200 }).catch(() => undefined);
  // A task with a running build opens in place from the Tasks list: the app runs that page's live progress itself
  // (docs/plans/task-page-in-app.md), so no page loads, and Stop is there as on a loaded page.
  await page.goto(`${base}/?view=all`);
  // Work's row selects it; the panel's Open full page opens the task page in place.
  const row = page.locator(`[data-row="${id}"] .k-row-t:visible`).first();
  await row.waitFor({ timeout: 15_000 });
  await page.evaluate(() => { window.__sameDocument = true; });
  await row.click();
  await page.locator("[data-work-panel] [data-work-open]").first().click();
  const stop = page.locator("form.task-stop-form button");
  await stop.waitFor({ timeout: 15_000 });
  if (new URL(page.url()).pathname !== `/t/${id}` || !(await page.evaluate(() => window.__sameDocument === true).catch(() => false))) throw new Error(`a task with a running build loaded a page: ${page.url()}`);
  await Promise.all([page.waitForNavigation(), stop.click()]);
  // While Toolroll stops it, the build is a wait, never Needs you (docs/plans/plain-toolroll.md P1.2). Read the list
  // first: a stop still unsettled after the read was unsettled during it.
  const needsYou = cli(["task", "list", "--view", "needs-you"]).tasks.some(one => one.rootId === id || one.id === id);
  const settledYet = rows(`SELECT settled_at FROM run_stop WHERE run = ${running.id}`)[0]?.settled_at ?? null;
  if (needsYou && settledYet === null) throw new Error("a build Toolroll is still stopping reads Needs you");
  await until("the task to be paused", async () => { await page.reload(); return (await page.locator('[data-task-control="paused"]').count()) > 0; }, { timeoutMs: 180_000, everyMs: 3000 });
  const stopped = rows(`SELECT requested_via, settlement FROM run_stop WHERE run = ${running.id}`)[0];
  if (stopped?.requested_via !== "web") throw new Error(`the stop: ${JSON.stringify(stopped)}`);
  await shot("task-paused");
  await page.evaluate(() => { for (const one of document.querySelectorAll("details")) one.open = true; });
  await Promise.all([page.waitForNavigation(), page.locator("form.task-resume-form button").click()]);
  const confirm = page.locator("form.resume-form");
  await confirm.waitFor({ timeout: 15_000 });
  await confirm.locator('input[name="token"]').fill(w.passwords.alex);
  await Promise.all([page.waitForNavigation(), confirm.locator("button").first().click()]);
  // The resume is a fact in the database: wait for it (bounded) rather than read it the instant the page returns.
  const resumedRow = () => rows(`SELECT resumed_by, resumed_via FROM run_stop WHERE run = ${running.id}`)[0];
  await until("the resume to be recorded", async () => resumedRow()?.resumed_by === "alex", { timeoutMs: 15_000, everyMs: 250 }).catch(() => undefined);
  const resumed = resumedRow();
  if (resumed?.resumed_by !== "alex") throw new Error(`the resume: ${JSON.stringify(resumed)}`);
  // The stopped build is already finished; the answer is the resumed one, which may not have started yet.
  const built = await builtAndChecked(id, 600_000, running.id);
  return { stopped: running.id, finished: built.id, settlement: stopped.settlement };
});

// ------------------------------------------------------------------ the lead

let leadChatOn = false;
async function turnLeadChatOn() {
  // Onboarding turned the lead on by itself and moved its form to Settings → Lead → Advanced.
  await page.goto(`${base}/settings/lead`);
  await page.locator("details.k-disclose:has(#lead-config-form)").evaluate(el => { el.open = true; });
  await page.selectOption("#lead-config-form select[name=provider]", w.leadProvider);
  await page.fill("#lead-config-form input[name=model]", w.agentModel);
  await kitSave(page, page.locator("#lead-config-form"), { password: w.passwords.alex });
  await page.goto(`${base}/chat`);
  await page.waitForSelector("[data-workspace-composer] textarea", { timeout: 15_000 });
  // The thread is the page: Work is a page of its own, never inside the conversation, and a desk opens ready to type.
  if (await page.locator("[data-workspace-chat] [data-work]").count() !== 0) throw new Error("Work is inside the conversation");
  if (!(await until("the composer to be ready to type on a desk", async () => page.evaluate(() => document.activeElement?.id === "lead-message"), { timeoutMs: 5_000, everyMs: 250 }).catch(() => false))) throw new Error("the composer isn't ready to type on a desk");
  // Every link Work has opens. Before the first task Work is Chat with its first-run checklist (pages.ts sends / there).
  await page.goto(`${base}/`);
  const home = new URL(page.url()).pathname === "/chat" ? "[data-first-run]" : "[data-work]";
  await page.locator(home).waitFor({ timeout: 15_000 });
  const links = await page.locator(`${home} a[href]`).evaluateAll(all => [...new Set(all.map(one => one.getAttribute("href")))]);
  for (const href of links) {
    const answer = await page.request.get(new URL(href, base).href);
    if (answer.status() >= 400) throw new Error(`Work's link ${href}: ${answer.status()}`);
  }
  leadChatOn = true;
}
await journey(["lead", "maya"], SCRIPTED, "Turn the lead chat on (first-run setup, with your password)", [], turnLeadChatOn);

/** Watch one lead reply on a page, from the send until its saved message (or its saved failure) replaces the live one:
 * every change to the live reply, timed from the send, with how many saved lead replies the thread had then. */
async function watchLiveReply(on, message, settled) {
  await on.goto(`${base}/chat`);
  const box = on.locator("[data-workspace-composer] textarea");
  await waitFor(box, "the chat box");
  const saved = 'article.lc-lead[data-message-id]';
  const before = await on.locator(saved).count();
  await box.fill(message);
  const send = on.locator('[data-workspace-composer] button[type="submit"].k-send:not(.k-stop):not([aria-disabled="true"])');
  await waitFor(send, "Send");
  await on.evaluate(selector => {
    window.__live = [];
    // Playwright can still be waiting for the button to settle. Count from the press, including input handling.
    let sentAt;
    window.addEventListener("pointerdown", event => { sentAt = event.timeStamp; }, { capture: true, once: true });
    const seen = () => {
      if (sentAt === undefined) return;
      const reply = document.querySelector("[data-live-reply]");
      if (reply === null) return;
      window.__live.push({ at: performance.now() - sentAt, status: reply.querySelector("[data-live-status]")?.textContent ?? "", text: reply.querySelector("[data-live-text]")?.textContent ?? "",
        done: reply.hasAttribute("data-live-done"), rows: reply.querySelectorAll("[data-live-row]").length, last: reply.lastElementChild?.matches("[data-live-row]") === true, checks: reply.querySelectorAll('[data-role="status.done"]').length,
        acts: reply.querySelectorAll("button, form, [data-view=chat-card], input").length, saved: document.querySelectorAll(selector).length });
    };
    new MutationObserver(seen).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
  }, saved);
  await send.click();
  await settled(before);
  return { before, samples: await on.evaluate(() => window.__live) };
}

await journey("lead", SCRIPTED, "The lead's reply shows live as it is written: one live row at once that names what it reads, finished work folded into a line, the words growing with your message held at the top before the saved reply replaces them, and a failed reply's words removed for its saved reason (desktop and phone)", ["Turn the lead chat on (first-run setup, with your password)"], async () => {
  // Synthetic journey copy: a scripted lead, two steps (a read, then a long answer streamed in small pieces).
  const answer = `Two tasks are **ready** to check: the payout guard and run #12's retry. ${"Both passed their checks and wait for you to look at them. ".repeat(8)}Open each one to review it.`;
  const streamed = { delayMs: 700, steps: [{ text: "I'll look through the open tasks first.", calls: [{ name: "list_tasks", arguments: {} }] }, { text: answer, calls: [], streamMs: 90 }] };
  script(
    { role: "lead", when: [/^Live reply on a desk/], answer: streamed },
    { role: "lead", when: [/^Live reply on a phone/], answer: streamed },
    { role: "lead", when: [/^Live reply that fails/], answer: { steps: [{ text: "Let me check the queue first, then I will answer.", calls: [{ name: "list_tasks", arguments: {} }], streamMs: 120 }, { fail: "scripted provider failure" }] } },
  );
  const check = (samples, before, where) => {
    const live = samples.filter(one => one.saved === before);
    // Acknowledged at once: the status line, before any word (the live row reads "Thinking").
    const first = live.find(one => one.status !== "");
    if (first === undefined || first.at > 1_000) throw new Error(`${where}: no live status within 1 s of sending: ${JSON.stringify(samples.slice(0, 3))}`);
    if (first.text !== "") throw new Error(`${where}: the first live state already had words: ${JSON.stringify(first)}`);
    const texts = [...new Set(live.map(one => one.text).filter(Boolean))];
    if (texts.length < 2 || !texts.every((one, index) => index === 0 || one.length >= texts[index - 1].length)) throw new Error(`${where}: the words didn't grow before the saved reply: ${JSON.stringify(texts.slice(0, 5))}`);
    if (!live.some(one => one.status === "Writing")) throw new Error(`${where}: the live row never read Writing: ${JSON.stringify([...new Set(live.map(one => one.status))])}`);
    // It names what it reads, and there is never a second live row, a check mark or "Working on it".
    if (!live.some(one => /^Looking (through (the|a|\d+)|for) tasks?$/.test(one.status))) throw new Error(`${where}: the live row never named the tasks: ${JSON.stringify([...new Set(live.map(one => one.status))])}`);
    const wrongRow = live.find(one => one.done ? one.rows !== 0 : one.rows !== 1 || !one.last);
    if (wrongRow) throw new Error(`${where}: expected one live row last while working and none after completion: ${JSON.stringify(wrongRow)}`);
    if (live.some(one => one.checks > 0 || /Working on it/.test(one.status))) throw new Error(`${where}: an empty status or a check mark in the live reply`);
    // Shaped on the server as the final reply is, and never a card, button or form while it is written.
    const raw = texts.find(one => one.includes("**") || one.includes("#12"));
    if (raw !== undefined) throw new Error(`${where}: unshaped live words: ${raw.slice(0, 160)}`);
    if (samples.some(one => one.acts > 0)) throw new Error(`${where}: the live reply carried a control`);
    return { firstStatusMs: Math.round(first.at), firstTextMs: Math.round(live.find(one => one.text !== "").at), snapshots: texts.length };
  };
  const answered = on => async before => {
    await until("the saved reply to replace the live one", async () => (await on.locator('article.lc-lead[data-message-id]').count()) === before + 1 && (await on.locator("[data-live-reply]").count()) === 0, { timeoutMs: 60_000, everyMs: 250 });
  };

  // Desktop: its own sentence and the folded work are there while it writes, Stop and Send both, the message held at the top.
  let seen = null;
  const desk = await watchLiveReply(page, "Live reply on a desk: what is ready to check?", async before => {
    await waitFor(page.locator("[data-live-reply] [data-live-text]"), "the live words", { timeoutMs: 20_000 });
    seen = await page.evaluate(() => {
      const box = document.querySelector(".lc-scroll > div").getBoundingClientRect(), mine = [...document.querySelectorAll(".lc-you[data-message-id]")].at(-1).getBoundingClientRect();
      const shown = one => one !== null && getComputedStyle(one).visibility === "visible" && one.getBoundingClientRect().width > 0;
      const [stop, send] = [document.querySelector(".k-stop"), document.querySelector(".k-send:not(.k-stop)")];
      return { said: document.querySelector("[data-live-reply] .lc-say")?.textContent ?? "", work: document.querySelector("[data-live-reply] [data-work-row]")?.textContent ?? "", top: Math.round(mine.top - box.top),
        acts: shown(stop) && shown(send) && stop.getBoundingClientRect().right <= send.getBoundingClientRect().left };
    });
    await shot("live-reply-writing");
    await answered(page)(before);
  });
  if (seen.said !== "I'll look through the open tasks first." || !/^(Looked through (a|\d+)|Found no) tasks?$/.test(seen.work)) throw new Error(`the work behind the live reply: ${JSON.stringify(seen)}`);
  if (seen.top < 0 || seen.top > 40) throw new Error(`the sent message isn't at the top: ${seen.top}px down`);
  if (!seen.acts) throw new Error("Stop and Send don't stand side by side while it works");
  // The saved answer keeps the same rows, and says how long it took.
  const kept = page.locator('article.lc-lead[data-message-id]').last();
  if (await kept.locator("[data-work-row]").innerText() !== seen.work || !/^Worked for \d+s$/.test(await kept.locator("[data-worked]").innerText())) throw new Error("the saved answer lost its work");
  const deskFacts = check(desk.samples, desk.before, "desktop");
  // No duplicate: the saved reply alone carries the words, shaped the same way.
  if (await page.locator("[data-workspace-chat]", { hasText: "Open each one to review it." }).locator("article").filter({ hasText: "Open each one to review it." }).count() !== 1) throw new Error("the reply shows twice");

  // Phone: the same, at a phone's width, with nothing wider than the screen.
  const phone = await alexPhone("light");
  const small = await watchLiveReply(phone, "Live reply on a phone: what is ready to check?", async before => {
    await waitFor(phone.locator("[data-live-reply] [data-live-text]"), "the live words on the phone", { timeoutMs: 20_000 });
    if (await phone.evaluate(() => document.scrollingElement.scrollWidth > innerWidth + 1)) throw new Error("the live reply is wider than the phone");
    await phone.screenshot({ path: join(w.out, "live-reply-phone.png") }).catch(() => undefined);
    await answered(phone)(before);
  });
  const phoneFacts = check(small.samples, small.before, "phone");
  await putPhoneDown();

  // A reply that fails after its first words: the words go at once, and the reason is read from the saved turn.
  const failed = await watchLiveReply(page, "Live reply that fails: check the queue.", async () => {
    await waitFor(page.locator("[data-lead-failed]"), "the saved failure in the thread", { timeoutMs: 60_000 });
  });
  if (!failed.samples.some(one => one.text.startsWith("Let me check the queue first"))) throw new Error(`the failing reply never showed its first words: ${JSON.stringify(failed.samples.slice(-3))}`);
  if (await page.locator("[data-live-text]").count() !== 0) throw new Error("a failed reply's words stayed on screen");
  const reason = await page.locator("[data-lead-failed]").innerText();
  // The provider failed without refusing the sign-in: the saved words don't guess at one.
  if (!/The chat provider failed\. Try again\./.test(reason)) throw new Error(`the failure shown: ${reason}`);
  // A reload (as after a restart) reads the same failure from the saved turn.
  await page.reload();
  await waitFor(page.locator("[data-lead-failed]"), "the saved failure after a reload");
  await shot("live-reply-failed");
  return { desktop: deskFacts, phone: phoneFacts };
});

await journey("lead", SCRIPTED, "Pages in Lead replies open and return to the same card", ["Turn the lead chat on (first-run setup, with your password)"], async () => {
  await watchHydration(page);
  await page.goto(base + "/projects");
  await untilHydrated(page);
  const opened = await post("/projects/open", { path: repo });
  if (opened.status !== 303) throw Error("Opening the Page project returned " + opened.status);
  const slug = "checkout-pricing";
  const fields = { repo: "r1", slug, rationale: "Document the checkout policy." };
  script(
    { role: "lead", when: [/^Draft the checkout policy/], answer: { steps: [
      { text: "", calls: [{ name: "find_tools", arguments: { query: "create a page" } }] },
      { text: "I’ll put the policy in a Page.", calls: [{ name: "page_create", arguments: {
        ...fields, title: "Checkout pricing", body: "## Discounts\nOne per order.\n\n## Refunds\nWithin 14 days." } }] },
      { hold: "checkout-policy", text: "The policy is ready for review.", calls: [] },
    ] } },
  );
  const original = page.viewportSize();
  const send = async prompt => {
    const box = page.locator("#lead-message");
    await waitFor(box, "the composer");
    await box.fill(prompt);
    await box.press("Enter");
  };
  const cards = page.locator('.lc-page[data-canvas-card="checkout-pricing"]');
  const pane = page.locator('[data-canvas-pane="checkout-pricing"]');
  const release = () => writeFileSync(join(w.provider.dir, "release-checkout-policy"), "");
  try {
    await page.goto(base + "/chat");
    await untilHydrated(page);
    await send("Draft the checkout policy for discounts and refunds.");
    await waitFor(cards.filter({ hasText: "Created" }), "the created Page while the Lead is still replying");
    if (!await page.locator("[data-live-reply]").count()) throw Error("The reply finished before its Page appeared");
    await cards.first().click();
    await waitFor(pane.getByText("Within 14 days.", { exact: true }), "the Page while the reply is running");
    release();
    await until("the saved answer replaces the live reply", async () => !await page.locator("[data-live-reply]").count()
      && await page.getByText("The policy is ready for review.", { exact: true }).first().isVisible());
    if (!await pane.isVisible()) throw Error("Saving the reply closed its Page");
    await page.goBack();
    await until("Back from the live Page focuses the saved card", async () => !await pane.count() &&
      await cards.first().evaluate(el => el === document.activeElement));
    const { readPage } = await import("../dist/pages.js");
    const { pageSections } = await import("../dist/page-sections.js");
    const readPolicy = () => {
      const saved = readPage(repo, slug);
      if (!saved.ok) throw Error(saved.message);
      return saved.page;
    };
    script(
      { role: "lead", when: [/^Allow two discounts/], answer: { steps: [
        { text: "", calls: [{ name: "find_tools", arguments: { query: "page_create page_write page_read" } }] },
        { text: "", calls: [{ name: "page_read", arguments: { repo: fields.repo, slug } }] },
        { text: "", calls: [{ name: "page_write", arguments: { ...fields, expected_digest: readPolicy().digest,
          title: "Checkout pricing for returning customers and international orders during the winter sale",
          body: "## Discounts\nTwo per order.\n\n## Refunds\nWithin 30 days." } },
          { name: "page_create", arguments: { ...fields, slug: "refund-checks", title: "Refund checks",
            body: "Check the refund window.\n\n[[live:tasks limit=8]]" } }] },
        { text: "Both changes are in.", calls: [] },
      ] } },
    );
    await send("Allow two discounts and extend refunds to 30 days.");
    await waitFor(page.getByText("Both changes are in.", { exact: true }).first(), "second reply");
    const collapsed = async () => cards.evaluateAll(nodes => nodes.length === 2 && nodes[0].dataset.latest === "false" &&
      !nodes[0].querySelector("small") && nodes[1].innerText.includes("Updated Discounts and Refunds") &&
      nodes[0].textContent.includes("winter sale"));
    await until("only the latest reply has the full card", collapsed);
    await page.reload();
    await untilHydrated(page);
    await until("both Page links restored after reload", collapsed);
    for (const [width, height] of [[1280, 800], [390, 844]]) for (const colorScheme of ["light", "dark"]) {
      const reducedMotion = colorScheme === "dark" ? "reduce" : "no-preference";
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme, reducedMotion });
      // The new size draws the cards again: scroll once they are as they stay, or the saved scroll is an old layout's.
      await settle(page);
      await until("both Page links at this size", collapsed);
      const card = width === 390 ? cards.first() : cards.last();
      await card.scrollIntoViewIfNeeded();
      await settle(page);
      const top = await page.locator(".lc-scroll-body").first().evaluate(el => el.scrollTop);
      if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) throw Error("Page card overflows chat");
      await shot("lead-page-" + width + "-" + colorScheme);
      await card.click();
      await waitFor(pane.getByText("Within 30 days.", { exact: true }), "the current refund policy");
      await settle(page);
      if (width > 760 && !await page.locator("#lead-message").isVisible()) throw Error("The Page hid chat");
      await shot("lead-page-open-" + width + "-" + colorScheme);
      await page.goBack();
      await until("Back restores the same card, scroll and focus", async () => !await pane.count() &&
        await card.evaluate((el, before) => el === document.activeElement &&
          Math.abs(el.closest(".lc-scroll-body").scrollTop - before) < 2, top), {
        seen: () => page.evaluate(before => { const box = document.querySelector(".lc-scroll-body"), on = document.activeElement;
          return `scroll ${box?.scrollTop} of ${box && box.scrollHeight - box.clientHeight} (was ${before}); focus on ${on?.tagName} ${on?.getAttribute("data-page-ref") ?? on?.id ?? ""}; cards ${
            [...document.querySelectorAll(".lc-page")].map(one => one.dataset.pageRef).join(", ")}`; }, top) });
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    const second = page.locator('.lc-page[data-canvas-card="refund-checks"]');
    const checks = page.locator('[data-canvas-pane="refund-checks"]');
    const draft = pane.getByLabel("Markdown", { exact: true });
    const words = "Keep the original receipt for refunds over $100.";
    await second.evaluate(el => el.querySelector("small").style.lineHeight = "80px");
    if (await second.evaluate(el => el.clientHeight < 100 || el.scrollHeight > el.clientHeight)) throw Error("Enlarged Page text was clipped");
    await second.evaluate(el => el.querySelector("small").style.removeProperty("line-height"));
    const { openStore } = await import("../dist/store.js");
    const fixture = openStore(w.db);
    const task = "refund-window";
    try {
      const now = new Date();
      fixture.createTask({ id: task, title: "Check the refund window" }, now);
      fixture.placeTask(fixture.lookupRef(task).id, repo, {}, now);
    } finally { fixture.close(); }
    await cards.last().click();
    await pane.getByRole("button", { name: "Edit", exact: true }).click();
    await draft.fill(words);
    for (const leave of [false, true]) {
      const dialog = page.waitForEvent("dialog");
      const switching = second.click();
      const prompt = await dialog;
      if (leave) await prompt.accept();
      else await prompt.dismiss();
      await switching;
      if (prompt.type() !== "confirm" || !prompt.message().includes("keep your draft")) throw Error("Missing Canvas draft prompt");
      if (!leave && await draft.inputValue() !== words) throw Error("Cancel lost the first Page draft");
    }
    const row = checks.locator('a[href="/t/' + task + '"]');
    await waitFor(row, "the second Page's live task");
    if (await pane.count()) throw Error("Both Pages stayed open");
    await row.click();
    await page.waitForURL(address => address.pathname === "/t/" + task);
    await page.locator("[data-task-page]").waitFor();
    await page.goBack();
    await waitFor(row, "Back from a task resumes the second Page");
    await page.goBack();
    await until("Back returns to the second card", async () => !await checks.count() && await second.evaluate(el => el === document.activeElement));
    await cards.last().click();
    await waitFor(draft, "recovered Page draft");
    if (await draft.inputValue() !== words) throw Error("Switching Pages lost unsaved words");
    page.once("dialog", dialog => dialog.accept());
    await pane.getByRole("button", { name: "Cancel", exact: true }).click();
    await pane.getByRole("button", { name: "Edit", exact: true }).waitFor();
    await page.goBack();
    await until("Back closes the first Page", async () => !await pane.count());
    // Synthetic Lead. Wait for the actual read before saving a competing edit in Canvas.
    for (const [width, height, days] of [[1280, 800, 45], [390, 844, 60]]) {
      await page.setViewportSize({ width, height });
      const current = readPolicy();
      const { sectionId, sectionDigest } = pageSections(current.body)[0];
      const prompt = "Add a delivery date under Discounts for the " + days + " day policy.";
      const hold = "discounts-" + width;
      const [rule] = script({ role: "lead", when: [new RegExp("^Add a delivery date under Discounts for the " + days)], answer: { steps: [
        { text: "", calls: [{ name: "find_tools", arguments: { query: "page_read page_edit" } }] },
        { text: "", calls: [{ name: "page_read", arguments: { repo: fields.repo, slug } }] },
        { text: "", calls: [{ name: "find_tools", arguments: { query: "page_edit" } }] },
        { hold, text: "", calls: [{ name: "page_edit", arguments: { ...fields, sectionId, sectionDigest,
          expected_digest: current.digest, operation: "append", value: "Delivery on Friday." } }] },
        { text: "I added the delivery date.", calls: [] },
      ] } });
      const slot = page.locator('[data-page-slot]:has(.lc-page[data-canvas-card="checkout-pricing"])').last();
      const previous = await slot.getAttribute("data-page-slot");
      await send(prompt);
      const human = current.body.replace(/Within \d+ days/, "Within " + days + " days");
      try {
        await until("Lead read the policy", () => w.provider.journal().some(e => e.rule === rule && e.step === 2));
        await cards.last().click();
        await pane.getByRole("button", { name: "Edit", exact: true }).click();
        await draft.fill(human);
        await pane.getByRole("button", { name: "Save", exact: true }).click();
        await until("the new refund period was saved", () => readPolicy().body === human);
        // The file is written before the page hears of it. Back until then asks about the draft, and the Page stays.
        await waitFor(pane.getByRole("button", { name: "Edit", exact: true }), "the page to show it saved");
        if (await pane.count()) await page.goBack();
        await until("the Page closed", async () => !await pane.count());
      } finally { writeFileSync(join(w.provider.dir, "release-" + hold), ""); }
      await until("both edits survived", () => readPolicy().body === human.replace("## Refunds", "Delivery on Friday.\n## Refunds"));
      // Until this reply is drawn, the last card is the previous reply's, which then shrinks and loses its Undo.
      await until("this reply's own card", async () => await slot.getAttribute("data-page-slot") !== previous);
      // The saved reply draws its own card in place of the live one, which can go between finding it and measuring it.
      await until("the card in the saved reply", () => slot.evaluate(el => !!el.closest("article[data-message-id]")));
      const undo = slot.getByRole("button", { name: "Undo", exact: true });
      await waitFor(undo, "Undo on this reply");
      await undo.scrollIntoViewIfNeeded();
      if (await slot.evaluate(el => el.scrollWidth > el.clientWidth)) throw Error("Undo overflows its card");
      // Measured from the slot: a finished undo is drawn again as a new element, so a held one can already be gone.
      const checkAction = () => slot.evaluate(row => {
        const el = row.querySelector(".lc-undo");
        const card = el.previousElementSibling.getBoundingClientRect(), action = el.getBoundingClientRect();
        const style = getComputedStyle(el), label = document.createRange();
        label.selectNodeContents(el);
        const inset = parseFloat(getComputedStyle(el.previousElementSibling).paddingLeft);
        const gap = card.right - label.getBoundingClientRect().right, off = action.top + action.height / 2 - card.top - card.height / 2;
        const wrong = [
          Math.abs(gap - inset) > 1 && `its words end ${gap}px from the card's edge, not ${inset}px`,
          action.width < 44 && `it is ${action.width}px wide`,
          action.height < 44 && `it is ${action.height}px high`,
          Math.abs(off) > 1 && `it is ${off}px off the card's middle`,
          style.borderTopWidth !== "0px" && `its border is ${style.borderTopWidth}`,
          style.backgroundColor !== "rgba(0, 0, 0, 0)" && `its background is ${style.backgroundColor}`,
          style.boxShadow !== "none" && `its shadow is ${style.boxShadow}`,
        ].filter(Boolean);
        if (wrong.length) throw Error(el.textContent + " needs a centered, unboxed 44px target: " + wrong.join("; ") + (el.previousElementSibling.dataset.latest === "true" ? "" : " (measured on an older reply's card)"));
      });
      await checkAction();
      await shot("lead-page-undo-" + width);
      await undo.press("Enter");
      await waitFor(slot.getByText("Undone", { exact: true }), "the confirmed Undo");
      await checkAction();
      if (readPolicy().body !== human) throw Error("Undo changed the refund period");
      await cards.last().click();
      await waitFor(pane.getByText("Within " + days + " days.", { exact: true }), "the saved refund period");
      await page.goBack();
      await until("Back after Undo", async () => !await pane.count());
    }
    rmSync(join(repo, "docs", "pages", "refund-checks.md"));
    rmSync(join(repo, "docs", "pages", slug + ".md"));
    await page.reload();
    await untilHydrated(page);
    await waitFor(page.getByText("This page was deleted.", { exact: true }).last(), "a deleted Page");
    await shot("lead-page-deleted");
  } finally {
    release();
    await page.emulateMedia({ colorScheme: null, reducedMotion: null });
    if (original) await page.setViewportSize(original);
  }
});

await journey("lead", SCRIPTED, "Chat first open: Frame-1 bottom scroll, SSR pin/aside/older with zero mount thread fetch, zero CLS through POST /read, and compressed Show earlier (desktop and phone)", ["Turn the lead chat on (first-run setup, with your password)"], async () => {
  const { openStore } = await import("../dist/store.js");
  // Ensure alex's main lead thread exists (already present after the live-reply journey; created via one quick scripted turn if run via --only).
  const readThreadId = () => {
    const store = openStore(w.db);
    try { return store.liveLeadThreadFor("alex", { kind: "lead", key: "" })?.id ?? null; }
    finally { store.close(); }
  };
  let threadId = readThreadId();
  if (threadId === null) {
    script({ role: "lead", when: [/^Open thread for first-open check$/], answer: { text: "Thread opened." } });
    await page.goto(`${base}/chat`);
    const box = page.locator("[data-workspace-composer] textarea");
    await waitFor(box, "the chat box");
    await box.fill("Open thread for first-open check");
    await page.locator('[data-workspace-composer] button[type="submit"].k-send:not(.k-stop)').click();
    await until("alex's lead thread to open and save its reply", async () => {
      const store = openStore(w.db);
      try {
        const found = store.liveLeadThreadFor("alex", { kind: "lead", key: "" });
        if (found === null || store.liveLeadTurnFor("alex") !== null) return false;
        return store.listLeadMessages(found.id, 10).some(m => m.role === "assistant" && m.text.includes("Thread opened."));
      } finally { store.close(); }
    }, { timeoutMs: 30_000, everyMs: 250 });
    threadId = readThreadId();
  }
  // Park the shared desktop tab off /chat so it never sends competing POST /read receipts during our checks.
  await page.goto("about:blank");
  const threadKey = `lead:${threadId}`;
  const insertedMsgIds = [];
  let pinId = null;
  let asideId = null;
  let readMarkKey = null;
  let readMarkAt = null;
  const previousRead = (() => {
    const store = openStore(w.db);
    try { return store.handle.prepare("SELECT last_read_key, last_read_at, updated_at FROM thread_read WHERE thread_key = ? AND account = 'alex'").get(threadKey) ?? null; }
    finally { store.close(); }
  })();

  // Seed 28 messages (newest is a tall multi-paragraph code reply) + 1 status pin + 1 aside + unread readMark 2 messages before the end.
  // Place timestamps strictly after any existing message in the thread so SQLite id order and readTimeline order agree.
  {
    const store = openStore(w.db);
    try {
      const latest = store.handle.prepare("SELECT MAX(created_at) AS max_at FROM lead_message WHERE thread = ?").get(threadId);
      const latestMs = typeof latest?.max_at === "string" ? Date.parse(latest.max_at) : NaN;
      const baseMs = Number.isFinite(latestMs) ? latestMs + 50 : Date.now() - 5_000;
      for (let i = 1; i <= 27; i++) {
        const at = new Date(baseMs + i * 50);
        const text = i % 2 === 1
          ? `Earlier seeded history #${i}: checking queue and build readiness.`
          : `Lead summary #${i}: all checks are green and ready for review.`;
        const id = store.appendLeadMessage({ thread: threadId, turn: null, role: i % 2 === 1 ? "operator" : "assistant", text }, at);
        insertedMsgIds.push(id);
      }
      // Put pin and aside before the final tall reply so the newest item in the timeline is an lm: message (valid for POST /read).
      const pinAt = new Date(baseMs + 27 * 50 + 10).toISOString();
      const pinRes = store.handle.prepare("INSERT INTO thread_pin (thread_key, pin_kind, lead, text, revision, created_at, refreshed_at) VALUES (?, 'status', NULL, 'Release checks are green; waiting on final review.', 1, ?, ?)").run(threadKey, pinAt, pinAt);
      pinId = Number(pinRes.lastInsertRowid);
      const asideAt = new Date(baseMs + 27 * 50 + 20).toISOString();
      const asideRes = store.handle.prepare("INSERT INTO thread_aside (thread_key, account, text, reply_to_key, origin, created_at) VALUES (?, 'alex', 'Hold deploy until migrations finish.', NULL, 'console', ?)").run(threadKey, asideAt);
      asideId = Number(asideRes.lastInsertRowid);
      const tallText = [
        "Final tall build summary for PR #1 verification.",
        "",
        "```ts",
        "export function checkScroll(el: HTMLElement): boolean {",
        "  const gap = el.scrollHeight - el.clientHeight - el.scrollTop;",
        "  return el.scrollHeight > el.clientHeight && gap <= 2;",
        "}",
        "```",
        "",
        "Every check passed with zero layout shifts and no redundant thread fetch on open.",
      ].join("\n");
      const lastAt = new Date(baseMs + 28 * 50);
      const lastId = store.appendLeadMessage({ thread: threadId, turn: null, role: "assistant", text: tallText }, lastAt);
      insertedMsgIds.push(lastId);
      readMarkKey = `lm:${insertedMsgIds[insertedMsgIds.length - 3]}`;
      readMarkAt = new Date(baseMs + 26 * 50).toISOString();
    } finally { store.close(); }
  }

  const resetReadMark = () => {
    const store = openStore(w.db);
    try {
      const nowIso = new Date().toISOString();
      store.handle.prepare("INSERT INTO thread_read (thread_key, account, last_read_key, last_read_at, updated_at) VALUES (?, 'alex', ?, ?, ?) ON CONFLICT(thread_key, account) DO UPDATE SET last_read_key = excluded.last_read_key, last_read_at = excluded.last_read_at, updated_at = excluded.updated_at").run(threadKey, readMarkKey, readMarkAt, nowIso);
    } finally { store.close(); }
  };

  const watchFirstFrameScroll = async p => {
    await p.addInitScript(() => {
      const samples = [];
      const paints = [];
      window.__firstFrameScroll = { samples, paints };
      const capture = (source, extra = {}) => {
        const scroller = document.querySelector(".ui-conversation > div");
        if (!scroller) return false;
        const msgs = [...document.querySelectorAll("article[data-message-id]")];
        const last = msgs.at(-1);
        const sRect = scroller.getBoundingClientRect();
        const lRect = last?.getBoundingClientRect() ?? null;
        const entry = {
          source,
          t: Math.round(performance.now()),
          readyState: document.readyState,
          hydrated: globalThis.__soRendered === true,
          scrollTop: scroller.scrollTop,
          scrollHeight: scroller.scrollHeight,
          clientHeight: scroller.clientHeight,
          gap: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
          lastVisible: lRect !== null && lRect.top < sRect.bottom && lRect.bottom <= sRect.bottom + 4,
          ...extra,
        };
        if (source === "paint") paints.push(entry);
        else samples.push(entry);
        return true;
      };
      try {
        new PerformanceObserver(list => {
          for (const entry of list.getEntries()) {
            capture("paint", { paintName: entry.name, paintAt: Math.round(entry.startTime) });
          }
        }).observe({ type: "paint", buffered: true });
      } catch { /* paint observer unavailable */ }
      let postLoadFrames = 0;
      const step = () => {
        const seen = capture("raf");
        if (document.readyState === "complete" && seen) postLoadFrames++;
        if (postLoadFrames < 3) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    });
  };

  const assertFirstFramesAtBottom = (label, phase, recorded, requirePreHydration) => {
    const { samples, paints } = recorded;
    if (!Array.isArray(samples) || samples.length === 0) {
      throw new Error(`${label} (${phase}): no rAF frame recorded where conversation existed (${JSON.stringify(recorded)})`);
    }
    const fcp = (paints ?? []).find(one => one.paintName === "first-contentful-paint");
    if (!fcp) {
      throw new Error(`${label} (${phase}): no first-contentful-paint sample recorded (${JSON.stringify(recorded)})`);
    }
    const first = samples[0];
    if (requirePreHydration && first.hydrated) {
      throw new Error(`${label} (${phase}): first rendered frame unexpectedly hydrated (${JSON.stringify(first)})`);
    }
    for (const frame of [first, fcp, ...samples, ...paints]) {
      if (!(frame.scrollHeight > frame.clientHeight)) {
        throw new Error(`${label} (${phase}): thread did not overflow on ${frame.source} (${JSON.stringify(frame)})`);
      }
      if (frame.scrollTop < frame.scrollHeight - frame.clientHeight - 2) {
        throw new Error(`${label} (${phase}): earlier rendered frame not at bottom on ${frame.source} (${JSON.stringify(frame)})`);
      }
      if (!frame.lastVisible) {
        throw new Error(`${label} (${phase}): last tall message not visible on ${frame.source} (${JSON.stringify(frame)})`);
      }
    }
  };

  const checkViewport = async (label, ctx, viewport) => {
    resetReadMark();
    // 1. Pre-hydration Frame-1 check: block workspace.js so React never hydrates, and record the very first rendered
    // frame (rAF + first-contentful-paint) before load rather than only sampling after load.
    const pre = await ctx.newPage();
    try {
      await pre.setViewportSize(viewport);
      await watchHydration(pre);
      await watchFirstFrameScroll(pre);
      await pre.route(/\/assets\/workspace\.[^/]+\.js$/, r => r.abort());
      const docRes = await pre.goto(`${base}/chat`, { waitUntil: "load" });
      const rawHtml = await docRes.text();
      if (rawHtml.includes("standing-orders:review-draft:")) throw new Error(`${label}: /chat landing still injected RESULT_REVIEW_SCRIPT`);
      await pre.waitForFunction(
        () => (window.__firstFrameScroll?.samples?.length ?? 0) > 0
          && (window.__firstFrameScroll?.paints ?? []).some(one => one.paintName === "first-contentful-paint"),
        null,
        { timeout: 10_000 },
      );
      const preFacts = await pre.evaluate(() => {
        const scroller = document.querySelector(".ui-conversation > div");
        const msgs = [...document.querySelectorAll("article[data-message-id]")];
        const last = msgs.at(-1);
        const sRect = scroller?.getBoundingClientRect() ?? null;
        const lRect = last?.getBoundingClientRect() ?? null;
        return {
          hydrated: globalThis.__soRendered === true,
          firstFrame: window.__firstFrameScroll,
          scrollTop: scroller?.scrollTop ?? -1,
          scrollHeight: scroller?.scrollHeight ?? 0,
          clientHeight: scroller?.clientHeight ?? 0,
          lastVisible: sRect !== null && lRect !== null && lRect.top < sRect.bottom && lRect.bottom <= sRect.bottom + 4,
          showEarlier: document.querySelectorAll("[data-show-earlier]").length,
          pinText: document.querySelector(".tv-pin")?.textContent ?? "",
          asideText: document.querySelector(".tv-aside")?.textContent ?? "",
          unreadCount: document.querySelectorAll("[data-unread]").length,
        };
      });
      if (preFacts.hydrated) throw new Error(`${label}: pre-hydration page unexpectedly hydrated`);
      assertFirstFramesAtBottom(label, "pre-hydration", preFacts.firstFrame, true);
      if (!(preFacts.scrollHeight > preFacts.clientHeight)) throw new Error(`${label}: thread did not overflow (${JSON.stringify(preFacts)})`);
      if (preFacts.scrollTop < preFacts.scrollHeight - preFacts.clientHeight - 2) throw new Error(`${label}: Frame-1 scroll not at bottom (${JSON.stringify(preFacts)})`);
      if (!preFacts.lastVisible) throw new Error(`${label}: last tall message not visible on Frame 1 (${JSON.stringify(preFacts)})`);
      if (preFacts.showEarlier !== 1) throw new Error(`${label}: Show earlier missing from Frame 1 (${JSON.stringify(preFacts)})`);
      if (!preFacts.pinText.includes("Release checks are green")) throw new Error(`${label}: SSR pin missing on Frame 1 (${JSON.stringify(preFacts)})`);
      if (!preFacts.asideText.includes("Hold deploy until migrations finish")) throw new Error(`${label}: SSR aside missing on Frame 1 (${JSON.stringify(preFacts)})`);
      if (preFacts.unreadCount !== 1) throw new Error(`${label}: SSR New unread divider missing on Frame 1 (${JSON.stringify(preFacts)})`);
    } finally { await pre.close(); }

    // 2. Full hydrated open: Frame-1 bottom scroll before hydration, 0 GET /engine/chat/thread on open, CLS === 0 through POST /read, compressed Show earlier.
    resetReadMark();
    const live = await ctx.newPage();
    try {
      await live.setViewportSize(viewport);
      await watchHydration(live);
      await watchFirstFrameScroll(live);
      await live.addInitScript(() => {
        window.__cls = 0;
        window.__clsSources = [];
        new PerformanceObserver(list => {
          for (const entry of list.getEntries()) {
            if (!entry.hadRecentInput) {
              window.__cls += entry.value;
              window.__clsSources.push({
                t: Math.round(entry.startTime),
                value: Number(entry.value.toFixed(6)),
                nodes: (entry.sources ?? []).map(s => ({
                  node: s.node ? `${s.node.tagName}.${s.node.className}#${s.node.getAttribute?.("data-item") ?? ""}` : "null",
                  prevY: Math.round(s.previousRect?.y ?? 0),
                  currY: Math.round(s.currentRect?.y ?? 0),
                  h: Math.round(s.currentRect?.height ?? 0),
                })),
              });
            }
          }
        }).observe({ type: "layout-shift", buffered: true });
      });
      const threadGets = [];
      const threadResponses = [];
      live.on("request", req => {
        if (req.method() === "GET" && req.url().includes("/engine/chat/thread/")) threadGets.push(req.url());
      });
      live.on("response", res => {
        if (res.url().includes("/engine/chat/thread/")) threadResponses.push(`${res.request().method()} ${res.status()} ${res.url()}`);
      });
      const readPosted = live.waitForResponse(
        res => res.request().method() === "POST" && res.url().includes("/engine/chat/thread/") && res.url().endsWith("/read"),
        { timeout: 15_000 },
      );
      await live.goto(`${base}/chat`, { waitUntil: "load" });
      await untilHydrated(live);
      await waitFor(live.locator("[data-workspace-composer] textarea"), `${label} composer`);
      if (threadGets.length !== 0) throw new Error(`${label}: unexpected GET /engine/chat/thread on open: ${JSON.stringify(threadGets)}`);
      const readRes = await readPosted.catch(async err => {
        const vis = await live.evaluate(() => ({ vis: document.visibilityState, unread: document.querySelectorAll("[data-unread]").length })).catch(() => null);
        throw new Error(`${label} waiting for POST /read: ${err.message}; seen=${JSON.stringify(threadResponses)}; dom=${JSON.stringify(vis)}`);
      });
      if (readRes.status() !== 200) throw new Error(`${label}: POST /read answered ${readRes.status()}`);
      await live.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      if (threadGets.length !== 0) throw new Error(`${label}: unexpected GET /engine/chat/thread after POST /read: ${JSON.stringify(threadGets)}`);
      const postRead = await live.evaluate(() => {
        const scroller = document.querySelector(".ui-conversation > div");
        return {
          cls: window.__cls,
          clsSources: window.__clsSources,
          firstFrame: window.__firstFrameScroll,
          scrollTop: scroller?.scrollTop ?? -1,
          scrollHeight: scroller?.scrollHeight ?? 0,
          clientHeight: scroller?.clientHeight ?? 0,
          unreadCount: document.querySelectorAll("[data-unread]").length,
          pinCount: document.querySelectorAll(".tv-pin").length,
          asideCount: document.querySelectorAll(".tv-aside").length,
          overflowX: document.scrollingElement.scrollWidth > window.innerWidth + 1,
        };
      });
      assertFirstFramesAtBottom(label, "live", postRead.firstFrame, false);
      if (postRead.cls !== 0) throw new Error(`${label}: non-zero CLS through POST /read (${postRead.cls}, sources=${JSON.stringify(postRead.clsSources)})`);
      if (postRead.unreadCount !== 1) throw new Error(`${label}: New unread divider disappeared after POST /read`);
      if (postRead.pinCount !== 1 || postRead.asideCount !== 1) throw new Error(`${label}: SSR extras missing after hydration (${JSON.stringify(postRead)})`);
      if (postRead.scrollTop < postRead.scrollHeight - postRead.clientHeight - 2) throw new Error(`${label}: scroll moved off bottom after hydration (${JSON.stringify(postRead)})`);
      if (postRead.overflowX) throw new Error(`${label}: horizontal overflow on /chat`);
      await live.screenshot({ path: join(w.out, `chat-first-open-${label}.png`) }).catch(() => undefined);

      // Clicking "Show earlier" fetches compressed GET /engine/chat/thread/<key>?limit=40&before=... and prepends earlier history.
      const earlierResPromise = live.waitForResponse(
        res => res.request().method() === "GET" && res.url().includes("/engine/chat/thread/") && res.url().includes("before="),
        { timeout: 15_000 },
      );
      await live.locator("[data-show-earlier]").click();
      const earlierRes = await earlierResPromise.catch(err => {
        throw new Error(`${label} waiting for Show earlier GET: ${err.message}; seen=${JSON.stringify(threadResponses)}`);
      });
      if (earlierRes.status() !== 200) throw new Error(`${label}: Show earlier answered ${earlierRes.status()}`);
      const encoding = earlierRes.headers()["content-encoding"] ?? "";
      if (encoding !== "br" && encoding !== "gzip") throw new Error(`${label}: Show earlier response was not compressed (${encoding})`);
      await waitFor(live.locator("article", { hasText: "Earlier seeded history #1:" }), `${label} earlier message #1`);
      const fcp = postRead.firstFrame.paints.find(one => one.paintName === "first-contentful-paint");
      return {
        cls: postRead.cls,
        encoding,
        threadGetsOnOpen: 0,
        firstRafGap: postRead.firstFrame.samples[0].gap,
        fcpGap: fcp.gap,
      };
    } finally { await live.close(); }
  };

  try {
    const desk = await checkViewport("desktop", page.context(), { width: 1440, height: 900 });
    const phone = await alexPhone("light");
    const small = await checkViewport("phone", phone.context(), { width: 390, height: 844 });
    await putPhoneDown();

    // 3. Deliver a real new live message to a mounted, open /chat and assert zero real GET /engine/chat/thread requests
    // (counted directly from Chromium page request events, covering both mount and live chat.version updates).
    const livePrompt = "Deliver a live reply without fetching thread window";
    const liveAnswer = "Live reply arrived over SSE with zero thread-window GET requests.";
    script({ role: "lead", when: [new RegExp(`^${livePrompt}$`)], answer: { text: liveAnswer } });
    const liveMsg = await page.context().newPage();
    let liveMessage;
    try {
      await liveMsg.setViewportSize({ width: 1440, height: 900 });
      await watchHydration(liveMsg);
      const liveThreadGets = [];
      const liveReadPosts = [];
      liveMsg.on("request", req => {
        if (req.method() === "GET" && req.url().includes("/engine/chat/thread/")) liveThreadGets.push(req.url());
      });
      liveMsg.on("response", res => {
        const req = res.request();
        if (req.method() === "POST" && req.url().includes("/engine/chat/thread/") && req.url().endsWith("/read")) {
          liveReadPosts.push({ status: res.status(), body: req.postData() ?? "" });
        }
      });
      await liveMsg.goto(`${base}/chat`, { waitUntil: "load" });
      await untilHydrated(liveMsg);
      const composer = liveMsg.locator("[data-workspace-composer] textarea");
      await waitFor(composer, "live-message composer");
      await liveMsg.evaluate(() => { window.__sameLiveChatDoc = true; });
      if (liveThreadGets.length !== 0) {
        throw new Error(`live-message check: unexpected GET /engine/chat/thread on open: ${JSON.stringify(liveThreadGets)}`);
      }
      await composer.fill(livePrompt);
      const sendBtn = liveMsg.locator('[data-workspace-composer] button[type="submit"].k-send:not(.k-stop):not([aria-disabled="true"])');
      await waitFor(sendBtn, "live-message Send");
      await sendBtn.click();
      const replyArticle = liveMsg.locator("article.lc-lead[data-message-id]", { hasText: liveAnswer });
      await waitFor(replyArticle, "live assistant reply on mounted /chat", { timeoutMs: 30_000 });
      await until("live reply indicator to clear", async () => (await liveMsg.locator("[data-live-reply]").count()) === 0, { timeoutMs: 20_000, everyMs: 200 });
      const newReplyId = await replyArticle.first().getAttribute("data-message-id");
      if (!newReplyId) throw new Error("live-message check: rendered reply missing data-message-id");
      const expectedReadKey = `lm:${newReplyId}`;
      await until(`POST /read for live reply ${expectedReadKey}`, () => liveReadPosts.some(one => {
        if (one.status !== 200) return false;
        try { return JSON.parse(one.body).key === expectedReadKey; } catch { return false; }
      }), { timeoutMs: 15_000, everyMs: 200 });
      await liveMsg.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      const liveState = await liveMsg.evaluate(() => ({
        sameDoc: window.__sameLiveChatDoc === true,
        pinCount: document.querySelectorAll(".tv-pin").length,
        asideCount: document.querySelectorAll(".tv-aside").length,
      }));
      if (!liveState.sameDoc) throw new Error("live-message check: /chat reloaded instead of updating in place");
      if (liveState.pinCount !== 1 || liveState.asideCount !== 1) {
        throw new Error(`live-message check: SSR extras lost after live update (${JSON.stringify(liveState)})`);
      }
      if (liveThreadGets.length !== 0) {
        throw new Error(`live-message check: unexpected GET /engine/chat/thread during live message delivery: ${JSON.stringify(liveThreadGets)}`);
      }
      liveMessage = { threadGets: liveThreadGets.length, replyMessageId: Number(newReplyId), readMarkKey: expectedReadKey };
    } finally { await liveMsg.close(); }

    // Task and project timelines have their own addresses, including for pagination and read receipts.
    const task = "check-totals";
    const fixture = openStore(w.db);
    const scopes = [{ kind: "project", key: repo }, { kind: "task", key: task }];
    try {
      const session = fixture.activeLeadSession("alex"), now = new Date(session.mintedAt);
      fixture.createTask({ id: task, title: "Check the receipt totals" }, now);
      fixture.placeTask(fixture.lookupRef(task).id, repo, {}, now);
      for (const scope of scopes) {
        const prior = fixture.openLeadThread("alex", session.ceilingDigest, now, scope).thread.id;
        fixture.appendLeadMessage({ thread: prior, turn: null, role: "operator", text: "Check last week’s receipts." }, now);
        fixture.startNewLeadThread("alex", scope, now);
        const thread = fixture.openLeadThread("alex", session.ceilingDigest, now, scope).thread.id;
        const at = now.toISOString();
        fixture.handle.prepare("INSERT INTO thread_pin (thread_key, pin_kind, text, revision, created_at, refreshed_at) VALUES (?, 'status', ?, 1, ?, ?)")
          .run(`lead:${thread}`, `Checking ${scope.kind} totals`, at, at);
        for (let i = 1; i <= 30; i++) fixture.appendLeadMessage({ thread, turn: null, role: "assistant", text: `Checked ${scope.kind} receipt #${i}.` }, now);
      }
      for (const [label, on] of [["desktop", page], ["phone", phone]]) {
        for (const { kind, key } of scopes) {
          // Give each viewport an unread message even if the other has marked the thread read.
          const thread = fixture.liveLeadThreadFor("alex", { kind, key }).id;
          const latest = fixture.appendLeadMessage({ thread, turn: null, role: "assistant", text: `Ready to review the ${label} totals.` }, new Date());
          const path = `/engine/chat/thread/${encodeURIComponent(`${kind}:${key}`)}`;
          await watchHydration(on);
          const [receipt] = await Promise.all([
            on.waitForResponse(res => res.request().method() === "POST" && res.url().endsWith("/read")),
            on.goto(`${base}/chat?${kind}=${encodeURIComponent(key)}`),
          ]);
          await untilHydrated(on);
          if (receipt.status() !== 200 || !receipt.url().endsWith(path + "/read")) throw new Error(`${label} ${kind} receipt: ${receipt.status()} ${receipt.url()}`);
          const mark = fixture.handle.prepare("SELECT last_read_key FROM thread_read WHERE thread_key = ? AND account = 'alex'").get(`lead:${thread}`);
          if (mark?.last_read_key !== `lm:${latest}`) throw new Error(`${label} ${kind} receipt missed the current conversation`);
          // On a phone a task's address opens its sheet over the chat, so go back to the chat as a person would.
          if (label === "phone" && kind === "task") {
            const [ink, page] = await on.locator("a.button-link[data-primary-action]:visible").evaluate(node => [getComputedStyle(node).color, getComputedStyle(node.parentElement).color]);
            if (ink === page) throw new Error(`Define the task has the page's text color on its button: ${ink}`);
            await on.getByRole("button", { name: "Back to chat" }).click();
          }
          await waitFor(on.locator(".tv-pin", { hasText: `Checking ${kind} totals` }), `${label} ${kind} pin`);
          await on.locator("[data-show-earlier]").click();
          await waitFor(on.locator("article", { hasText: `Checked ${kind} receipt #1.` }), `${label} ${kind} first message`);
          if (await on.locator("[data-show-earlier]").count()) throw new Error(`${label} ${kind} still has an earlier page`);
        }
        // In the task chat, a saved live reply shifts the 20-message window. With the cursor exhausted, every loaded row must remain.
        const keys = () => on.locator("#chat-thread [data-item]").evaluateAll(nodes => nodes.map(node => node.dataset.item));
        const before = await keys();
        const prompt = `Summarize the receipts for ${label}`;
        const answer = `The totals match the ${label} report.`;
        script({ role: "lead", when: [new RegExp(prompt)], answer: { text: answer } });
        await on.locator("[data-workspace-composer] textarea").fill(prompt);
        await on.locator('[data-workspace-composer] button[type="submit"].k-send:not(.k-stop):not([aria-disabled="true"])').click();
        await waitFor(on.locator("article.lc-lead[data-message-id]", { hasText: answer }), `${label} task saved reply`);
        const after = await keys();
        if (before.length < 31 || before.some((id, i) => after[i] !== id) || new Set(after).size !== after.length)
          throw new Error(`${label} task history changed on reply: ${before} → ${after}`);
        await on.goto("about:blank");
      }

      // Wake the same mounted task chat after more than a full live window, then change its
      // conversation while the old page is in flight. The task URL stays the same throughout.
      const scope = scopes[1];
      for (const [label, on] of [["desktop", page], ["phone", phone]]) {
        await on.goto(`${base}/chat?task=${task}`);
        await untilHydrated(on);
        if (label === "phone") await on.getByRole("button", { name: "Back to chat" }).click();
        const earlier = on.locator("[data-show-earlier]");
        const rows = on.locator("#chat-thread [data-item^='lm:']");
        const keys = () => rows.evaluateAll(nodes => nodes.map(node => node.dataset.item));
        const wake = () => on.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
        const batch = (title, length, detail = "") => {
          const thread = fixture.liveLeadThreadFor(session.approver, scope).id;
          return Array.from({ length }, (_, i) => {
            const text = `${title} receipt #${i + 1} for the ${label} report.${detail}`;
            return `lm:${fixture.appendLeadMessage({ thread, turn: null, role: "assistant", text }, new Date())}`;
          });
        };
        const loaded = (await keys())[0];
        const scroller = on.locator(".lc-scroll-body");
        const toTop = async () => {
          await scroller.evaluate(node => { node.scrollTop = 0; });
          await settle(on);
        };
        await toTop();
        await earlier.click();
        await until(`${label} loaded task history`, async () => (await keys())[0] !== loaded);
        await toTop();
        const away = fixture.transact(() => batch("Reviewed", 185));
        await wake();
        await waitFor(on.locator(`[data-item="${away.at(-1)}"]`), `${label} reply after waking`);
        if ((await keys()).join() !== away.slice(-20).join()) throw new Error(`${label} joined disconnected chat windows`);
        // Trim off the first visible message without a scroll event to establish a new anchor.
        away.push(...batch("Matched", 1));
        await wake();
        await waitFor(on.locator(`[data-item="${away.at(-1)}"]`), `${label} trimmed window`);
        await settle(on);
        if (await scroller.evaluate(node => node.scrollTop !== 0)) throw new Error(`${label} left the top during reset or trim`);
        // Measure synchronous history reads only. The textarea sizes itself independently.
        const reads = await scroller.evaluate(node => {
          const input = document.querySelector("[data-workspace-composer] textarea");
          const draft = input.value;
          let count = 0;
          const type = text => {
            Reflect.set(HTMLTextAreaElement.prototype, "value", text, input);
            input.dispatchEvent(new Event("input", { bubbles: true }));
          };
          Object.defineProperty(node, "scrollHeight", { configurable: true, get() { count++; return Reflect.get(Element.prototype, "scrollHeight", this); } });
          try {
            for (let i = 0; i < 50; i++) type(input.value + "i");
            if (input.value.length !== draft.length + 50) throw new Error("The draft lost keystrokes");
            return count;
          } finally {
            delete node.scrollHeight;
            type(draft);
          }
        });
        if (reads) throw new Error(`${label} typing measured the unchanged history ${reads} times`);

        // A broken response must leave the same page available. Read through the limit,
        // jump back, and check that the live cursor still retrieves the evicted rows.
        await on.route("**/engine/chat/thread/*?*before=*", route => route.fulfill({ status: 204 }), { times: 1 });
        await earlier.click();
        await waitFor(on.locator("[data-show-earlier]:enabled"), `${label} retry history`);
        for (const count of [60, 100, 140, 180]) {
          await toTop();
          const first = on.locator(`[data-item="${(await keys())[0]}"]`);
          const top = (await first.boundingBox()).y;
          await earlier.click();
          await waitFor(on.locator(`[data-item="${away.at(-count)}"]`), `${label} recovered receipt ${count}`);
          await settle(on);
          const moved = (await first.boundingBox()).y - top;
          if (Math.abs(moved) > 2) throw new Error(`${label} Show earlier moved the reader ${moved}px at ${count}`);
          if ((await keys()).join() !== away.slice(-count).slice(0, 160).join()) throw new Error(`${label} wrong history range at ${count}`);
        }
        // A full window of new, long replies makes the live page taller than the detached page.
        const detached = await keys();
        const form = on.locator("[data-chat-version]");
        const version = await form.getAttribute("data-chat-version");
        away.push(...fixture.transact(() => batch("Audited", 21, "\n\n" + Array.from({ length: 80 }, (_, i) => `- Line ${i + 1} matches the statement.`).join("\n"))));
        await wake();
        await until(`${label} live window changed`, async () => await form.getAttribute("data-chat-version") !== version);
        if ((await keys()).join() !== detached.join()) throw new Error(`${label} new replies displaced earlier messages`);
        await on.getByRole("button", { name: "Jump to latest" }).click();
        await waitFor(on.locator(`[data-item="${away.at(-1)}"]`), `${label} back at latest receipt`);
        await settle(on);
        const gap = await scroller.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop);
        if (Math.abs(gap) > 1) throw new Error(`${label} Jump to latest stopped ${gap}px short`);
        await earlier.click();
        await waitFor(on.locator(`[data-item="${away.at(-60)}"]`), `${label} recovered earlier page`);
        if ((await keys()).join() !== away.slice(-60).join()) throw new Error(`${label} lost receipts after returning to latest`);

        // Until this page arrives, a new conversation can already own the same task address.
        const release = Promise.withResolvers();
        let held = false;
        await on.route("**/engine/chat/thread/*?*before=*", async route => {
          const response = await route.fetch();
          held = true;
          await release.promise;
          await route.fulfill({ response });
        }, { times: 1 });
        await earlier.click();
        let fresh;
        try {
          await until(`${label} earlier page in flight`, () => held);
          if (!fixture.startNewLeadThread(session.approver, scope, new Date()).ok) throw new Error("Task conversation still busy");
          await wake();
          await until(`${label} empty conversation`, async () => await rows.count() === 0 && await earlier.count() === 0);
          fresh = fixture.transact(() => {
            fixture.openLeadThread(session.approver, session.ceilingDigest, new Date(), scope);
            return batch("Filed", 25);
          });
          await wake();
          await waitFor(on.locator(`[data-item="${fresh.at(-1)}"]`), `${label} new task conversation`);
        } finally {
          const oldPage = held ? on.waitForResponse(res => res.url().includes("before=")) : Promise.resolve(null);
          release.resolve();
          await oldPage;
        }
        await settle(on);
        if ((await keys()).join() !== fresh.slice(-20).join() || !await earlier.isEnabled())
          throw new Error(`${label} inherited the previous conversation's page or loading state`);

        await earlier.scrollIntoViewIfNeeded();
        await settle(on);
        const anchor = rows.first();
        const first = await anchor.getAttribute("data-item");
        const top = (await anchor.boundingBox()).y;
        await earlier.click();
        await waitFor(on.locator(`[data-item="${fresh[0]}"]`), `${label} first new receipt`);
        await settle(on);
        const moved = (await on.locator(`[data-item="${first}"]`).boundingBox()).y - top;
        if (Math.abs(moved) > 2 || (await keys()).slice(-50).join() !== [...away.slice(-25), ...fresh].join())
          throw new Error(`${label} wrong earlier cursor or reading position moved ${moved}px`);
        await on.goto("about:blank");
      }
    } finally { fixture.close(); }
    return { desktop: desk, phone: small, liveMessage };
  } finally {
    const store = openStore(w.db);
    try {
      if (insertedMsgIds.length > 0) {
        const marks = insertedMsgIds.map(() => "?").join(",");
        store.handle.prepare(`DELETE FROM lead_message WHERE id IN (${marks})`).run(...insertedMsgIds);
      }
      if (pinId !== null) store.handle.prepare("DELETE FROM thread_pin WHERE id = ?").run(pinId);
      if (asideId !== null) store.handle.prepare("DELETE FROM thread_aside WHERE id = ?").run(asideId);
      if (previousRead !== null) {
        store.handle.prepare("INSERT INTO thread_read (thread_key, account, last_read_key, last_read_at, updated_at) VALUES (?, 'alex', ?, ?, ?) ON CONFLICT(thread_key, account) DO UPDATE SET last_read_key = excluded.last_read_key, last_read_at = excluded.last_read_at, updated_at = excluded.updated_at")
          .run(threadKey, previousRead.last_read_key, previousRead.last_read_at, previousRead.updated_at);
      } else {
        store.handle.prepare("DELETE FROM thread_read WHERE thread_key = ? AND account = 'alex'").run(threadKey);
      }
    } finally { store.close(); }
  }
});

await journey("lead", SCRIPTED, "Mid-answer messages join in place, stay ordered across reload, and Stop keeps the work (desktop and phone, light and dark)", ["Turn the lead chat on (first-run setup, with your password)"], async () => {
  const shotDir = process.env.TOOLROLL_WEBUI_SHOT_DIR || null;
  if (shotDir) mkdirSync(shotDir, { recursive: true });
  const saveShot = async (on, name) => {
    await settle(on);
    await on.screenshot({ path: join(w.out, `${name}.png`) }).catch(() => undefined);
    if (shotDir) await on.screenshot({ path: join(shotDir, `${name}.png`) });
  };
  const firstPrompt = "What are the next key improvements we should focus on?";
  const secondPrompt = "Can you also search the latest GitHub commits for the web UI?";
  const thirdPrompt = "Audit the retry handler for timeout edge cases.";
  const earlyPrompt = "Draft the changelog for this week.";
  script(
    { role: "lead", when: [/What are the next key improvements/], answer: { steps: [
      { hold: "join-first", text: "I'll check the open tasks and recent release notes first.", calls: [{ name: "list_tasks", arguments: {} }] },
      { hold: "join-second", text: "", calls: [{ name: "list_repos", arguments: {} }] },
      { text: "I combined both requests: prioritized the checkout fix and reviewed the latest web UI commits.", calls: [] },
    ] } },
    { role: "lead", when: [/Audit the retry handler/], answer: { steps: [
      { text: "Checking the retry handler and timeout bounds.", calls: [{ name: "list_tasks", arguments: {} }] },
      { hold: "stop-turn", text: "Completed full retry audit.", calls: [] },
    ] } },
    { role: "lead", when: [/Draft the changelog for this week/], answer: { steps: [{ hold: "early-stop", text: "Changelog drafted.", calls: [] }] } },
  );
  const release = name => writeFileSync(join(w.provider.dir, "release-" + name), "");
  const desk = await signIn("alex", { width: 1440, height: 900 }, "light");
  try {
    await watchHydration(desk);
    await desk.goto(`${base}/chat`);
    await untilHydrated(desk);
    const box = desk.locator("#lead-message");
    await waitFor(box, "the lead chat composer");

    // 1. Send first message (pressing Return).
    await box.fill(firstPrompt);
    await box.press("Enter");
    await until("first turn to be running", async () => rows("SELECT id FROM mate_turn WHERE state = 'running'").length === 1, { timeoutMs: 15_000 });
    await waitFor(desk.locator("[data-live-reply] [data-live-row]"), "live row for first answer", { timeoutMs: 15_000 });
    const firstTurnId = rows("SELECT id FROM mate_turn WHERE state = 'running' ORDER BY id DESC LIMIT 1")[0].id;
    // The composer shows Stop beside Send from the moment the live row is there (no wait for a later refresh).
    const readComposer = () => desk.evaluate(() => {
      const shown = el => el !== null && getComputedStyle(el).visibility === "visible" && el.getBoundingClientRect().width > 0;
      const stop = document.querySelector(".k-stop");
      const send = document.querySelector('.k-send:not(.k-stop)');
      const status = document.querySelector("[data-live-status]")?.textContent ?? "";
      return { both: shown(stop) && shown(send), status };
    });
    const composerCheck = await readComposer();
    if (!composerCheck.both) throw new Error("Stop and Send are not both visible while working");
    if (/working on it/i.test(composerCheck.status)) throw new Error(`live row showed forbidden placeholder: ${composerCheck.status}`);

    // 2. Send second message mid-answer with Return: must queue/wait AFTER the live row and never stop the running turn.
    await box.fill(secondPrompt);
    await waitFor(desk.locator('[data-workspace-composer] button[type="submit"].k-send:not(.k-stop):not([aria-disabled="true"])'), "Send ready for mid-answer follow-up", { timeoutMs: 15_000 });
    await box.press("Enter");
    await waitFor(desk.locator("[data-waiting-message]"), "waiting message after live row", { timeoutMs: 15_000 });
    if (rows(`SELECT state FROM mate_turn WHERE id = ${firstTurnId}`)[0]?.state !== "running") {
      throw new Error("Pressing Return mid-answer stopped the running turn");
    }
    const msg2Id = Number(await desk.locator("[data-waiting-message]").first().getAttribute("data-message-id"));
    const waitingFacts = await desk.evaluate(id => {
      const live = document.querySelector("[data-live-reply]");
      const waiting = document.querySelector(`[data-message-id="${id}"]`);
      const afterLive = live !== null && waiting !== null && Boolean(live.compareDocumentPosition(waiting) & Node.DOCUMENT_POSITION_FOLLOWING);
      const delivery = waiting?.querySelector(".lc-delivery")?.textContent ?? "";
      const hasRemove = waiting?.querySelector(".so-queued-remove") !== null;
      const nestedBox = waiting?.querySelector(".lc-bubble .so-queued") !== null;
      return { afterLive, delivery, hasRemove, nestedBox, count: document.querySelectorAll(`[data-message-id="${id}"]`).length };
    }, msg2Id);
    if (!waitingFacts.afterLive || !waitingFacts.delivery.includes("Will be read next") || !waitingFacts.hasRemove || waitingFacts.nestedBox || waitingFacts.count !== 1) {
      throw new Error(`waiting message check failed: ${JSON.stringify(waitingFacts)}`);
    }
    await saveShot(desk, "waiting-desktop-light");

    // 3. The first step ends: the same answer reads message #2 and goes on, the message between the work before and after it.
    release("join-first");
    await waitFor(desk.locator(`[data-live-reply] [data-joined-message="${msg2Id}"]`), "joined message inside live reply", { timeoutMs: 10_000 });
    const liveJoinFacts = await desk.evaluate(id => {
      const live = document.querySelector("[data-live-reply]");
      const order = [...live.children].map(el => el.getAttribute("data-work-row") ?? el.getAttribute("data-joined-message") ?? (el.hasAttribute("data-live-row") ? "live" : el.className.split(" ")[0]));
      return {
        order,
        count: document.querySelectorAll(`[data-message-id="${id}"]`).length,
        waitingCount: document.querySelectorAll("[data-waiting-message]").length,
      };
    }, msg2Id);
    if (liveJoinFacts.count !== 1 || liveJoinFacts.waitingCount !== 0 || JSON.stringify(liveJoinFacts.order) !== JSON.stringify(["lc-say", "w1", String(msg2Id), "live"])) {
      throw new Error(`live join order failed: ${JSON.stringify(liveJoinFacts)}`);
    }

    // 4. The answer finishes: one turn answered both messages, and a reload shows the same order.
    release("join-second");
    await until("first turn to finish and save its answer", async () => {
      const row = rows(`SELECT state FROM mate_turn WHERE id = ${firstTurnId}`)[0];
      return row?.state === "answered" && rows(`SELECT id FROM lead_message WHERE turn = ${firstTurnId} AND role = 'assistant'`).length === 1;
    }, { timeoutMs: 30_000, everyMs: 250 });
    const savedReplyId = rows(`SELECT id FROM lead_message WHERE turn = ${firstTurnId} AND role = 'assistant' ORDER BY id DESC LIMIT 1`)[0].id;
    if (rows("SELECT COUNT(*) AS n FROM mate_turn WHERE id > " + firstTurnId)[0].n !== 0) throw new Error("the joined message was answered by a second turn");
    await watchHydration(desk);
    await desk.reload();
    await untilHydrated(desk);
    await waitFor(desk.locator(`[data-message-id="${savedReplyId}"] [data-joined-message="${msg2Id}"]`), "joined message after reload", { timeoutMs: 15_000 });
    const reloadFacts = await desk.evaluate(([replyId, joinedId]) => {
      const reply = document.querySelector(`[data-message-id="${replyId}"]`);
      const order = [...reply.children].map(el => el.getAttribute("data-work-row") ?? el.getAttribute("data-joined-message") ?? el.className.split(" ")[0]);
      return { order, count: document.querySelectorAll(`[data-message-id="${joinedId}"]`).length };
    }, [savedReplyId, msg2Id]);
    if (reloadFacts.count !== 1 || JSON.stringify(reloadFacts.order.slice(0, 5)) !== JSON.stringify(["lc-say", "w1", String(msg2Id), "w2", "lc-body"])) {
      throw new Error(`reload order failed: ${JSON.stringify(reloadFacts)}`);
    }

    // 5. Another answer: its first step ends, then Stop. What it had done stays, with quiet words for the stop.
    await box.fill(thirdPrompt);
    await waitFor(desk.locator('[data-workspace-composer] button[type="submit"].k-send:not(.k-stop):not([aria-disabled="true"])'), "Send ready for third prompt", { timeoutMs: 15_000 });
    await box.press("Enter");
    await until("third turn to be running", async () => rows("SELECT id FROM mate_turn WHERE state = 'running'").length === 1, { timeoutMs: 15_000 });
    const stopTurnId = rows("SELECT id FROM mate_turn WHERE state = 'running' ORDER BY id DESC LIMIT 1")[0].id;
    await waitFor(desk.locator('[data-live-reply] .lc-say'), "the first step's words", { timeoutMs: 15_000 });
    await until("the first step's work to be saved", async () => /"kind":"work"/.test(String(rows(`SELECT work FROM mate_turn WHERE id = ${stopTurnId}`)[0]?.work ?? "")), { timeoutMs: 15_000, everyMs: 200 });
    await desk.locator(".k-stop").click();
    await waitFor(desk.locator("[data-stopped-answer]"), "kept stopped answer in thread", { timeoutMs: 20_000 });
    release("stop-turn");
    await watchHydration(desk);
    await desk.reload();
    await untilHydrated(desk);
    await waitFor(desk.locator("[data-stopped-answer]"), "kept stopped answer after reload", { timeoutMs: 15_000 });
    const stopFacts = await desk.evaluate(() => {
      const stopped = document.querySelector("[data-stopped-answer]");
      const card = stopped?.closest("article");
      const allText = document.querySelector("#chat-thread")?.textContent ?? "";
      return {
        notice: stopped?.textContent ?? "",
        quietClass: stopped?.className ?? "",
        work: card?.querySelector('[data-work-row="w1"]')?.textContent ?? "",
        say: card?.querySelector(".lc-say")?.textContent ?? "",
        failedBanner: document.querySelector("[data-lead-failed]") !== null,
        falseNotSent: /Not sent/i.test(allText),
      };
    });
    if (stopFacts.notice !== "You stopped this answer." || stopFacts.quietClass !== "lc-stopped" || stopFacts.work === "" || !stopFacts.say.includes("retry handler") || stopFacts.failedBanner || stopFacts.falseNotSent) {
      throw new Error(`stopped answer check failed: ${JSON.stringify(stopFacts)}`);
    }

    // 5b. A Stop tapped the moment the button shows still stops the turn: the first live snapshot already names its turn,
    // and the answer is still held at its first step (never released) while the tap lands.
    await box.fill(earlyPrompt);
    await waitFor(desk.locator('[data-workspace-composer] button[type="submit"].k-send:not(.k-stop):not([aria-disabled="true"])'), "Send ready for the early-stop prompt", { timeoutMs: 15_000 });
    await box.press("Enter");
    await waitFor(desk.locator(".k-composer.working .k-stop"), "Stop beside Send", { timeoutMs: 15_000 });
    // Tap the moment Stop shows; the turn it names is whatever the page posts, and that exact turn must end stopped.
    const [stopPost] = await Promise.all([
      desk.waitForRequest(r => new URL(r.url()).pathname === "/chat/mate/stop" && r.method() === "POST"),
      desk.locator(".k-stop").click(),
    ]);
    const earlyTurnId = Number(new URLSearchParams(stopPost.postData() ?? "").get("turn"));
    if (!Number.isInteger(earlyTurnId) || earlyTurnId <= 0) throw new Error(`Stop named no turn: ${stopPost.postData()}`);
    // The turn the Stop names must be the one answering this prompt, found apart from the page (an earlier, already
    // stopped turn would otherwise pass the check below while this one ran on).
    const promptTurnId = rows(`SELECT turn FROM lead_message WHERE role = 'operator' AND text = '${earlyPrompt.replaceAll("'", "''")}' ORDER BY id DESC LIMIT 1`)[0]?.turn;
    if (promptTurnId !== earlyTurnId) throw new Error(`Stop named turn ${earlyTurnId}, but the early prompt is answered by turn ${promptTurnId}`);
    await until("the early Stop to end that turn", async () => rows(`SELECT state FROM mate_turn WHERE id = ${earlyTurnId}`)[0]?.state !== "running", { timeoutMs: 20_000, everyMs: 200 });
    const earlyEnd = rows(`SELECT state, failure_reason FROM mate_turn WHERE id = ${earlyTurnId}`)[0];
    if (earlyEnd?.failure_reason !== "stopped") throw new Error(`an early Stop did not stop the turn it named: ${JSON.stringify(earlyEnd)}`);
    release("early-stop");

    // 6. Desktop light & dark screenshots (1440x900).
    await saveShot(desk, "desktop-light");
    await desk.emulateMedia({ colorScheme: "dark" });
    await saveShot(desk, "desktop-dark");
    await desk.emulateMedia({ colorScheme: "light" });

    // 7. Verify "New reply" bar never covers words being read (shrink viewport briefly or scroll up if already scrollable).
    await desk.setViewportSize({ width: 1440, height: 520 });
    await desk.evaluate(() => {
      const scroller = document.querySelector(".lc-scroll-body");
      scroller.scrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight - 200);
      scroller.dispatchEvent(new Event("scroll"));
    });
    await waitFor(desk.locator("[data-jump-latest]"), "New reply button when scrolled up", { timeoutMs: 5_000 });
    const jumpOverlap = await desk.evaluate(() => {
      const scroller = document.querySelector(".lc-scroll-body").getBoundingClientRect();
      const bar = document.querySelector("[data-jump-bar]").getBoundingClientRect();
      const btn = document.querySelector("[data-jump-latest]").getBoundingClientRect();
      return {
        scrollerHeight: Math.round(scroller.height),
        scrollerBottom: Math.round(scroller.bottom),
        barTop: Math.round(bar.top),
        btnTop: Math.round(btn.top),
        label: document.querySelector("[data-jump-latest]").textContent,
      };
    });
    if (jumpOverlap.scrollerHeight < 150 || jumpOverlap.barTop < jumpOverlap.scrollerBottom - 1 || jumpOverlap.btnTop < jumpOverlap.scrollerBottom - 1 || jumpOverlap.label !== "New reply") {
      throw new Error(`New reply covered scroll viewport or collapsed height: ${JSON.stringify(jumpOverlap)}`);
    }
    await saveShot(desk, "new-reply-desktop-light");
    await desk.locator("[data-jump-latest]").click();
    await until("New reply button to hide at bottom", async () => (await desk.locator("[data-jump-latest]").count()) === 0, { timeoutMs: 5_000, everyMs: 100 });

    // 8. Phone light & dark screenshots (390x844) + horizontal overflow and scroll viewport checks.
    const phone = await alexPhone("light");
    try {
      await watchHydration(phone);
      await phone.goto(`${base}/chat`);
      await untilHydrated(phone);
      await waitFor(phone.locator("[data-stopped-answer]").first(), "stopped answer on phone", { timeoutMs: 15_000 });
      const phoneFacts = await phone.evaluate(() => ({
        overflow: document.scrollingElement.scrollWidth > innerWidth + 1,
        scrollerHeight: Math.round(document.querySelector(".lc-scroll-body").getBoundingClientRect().height),
      }));
      if (phoneFacts.overflow || phoneFacts.scrollerHeight < 200) {
        throw new Error(`phone layout check failed: ${JSON.stringify(phoneFacts)}`);
      }
      await saveShot(phone, "phone-light");
      await phone.emulateMedia({ colorScheme: "dark" });
      await saveShot(phone, "phone-dark");
      // Also click "New reply" on phone to show the bottom of the thread (joined message + stopped answer).
      await phone.emulateMedia({ colorScheme: "light" });
      if (await phone.locator("[data-jump-latest]").count() > 0) {
        await phone.locator("[data-jump-latest]").click();
        await until("phone New reply to hide at end", async () => (await phone.locator("[data-jump-latest]").count()) === 0, { timeoutMs: 5_000, everyMs: 100 });
      }
      await saveShot(phone, "phone-bottom-light");
      await phone.emulateMedia({ colorScheme: "dark" });
      await saveShot(phone, "phone-bottom-dark");
    } finally {
      await putPhoneDown();
    }

    return { msg2Id, savedReplyId, stopTurnId, waitingFacts, liveJoinFacts, reloadFacts, stopFacts, jumpOverlap };
  } finally {
    await desk.close();
  }
});

await journey("lead", REAL_MODEL, "The lead answers a question about the project from its files (real coding agent turn)", ["Turn the lead chat on (first-run setup, with your password)"], async () => {
  // The project's code index, refreshed the way Settings → Knowledge does, so the lead's project search reads a current one.
  await page.goto(`${base}/settings/knowledge?repo=${encodeURIComponent(repo)}`);
  const refreshed = await post("/settings/knowledge/refresh", { repo });
  if (refreshed.status !== 200) throw new Error(`refreshing the project's code index answered ${refreshed.status}: ${refreshed.body.slice(0, 200)}`);
  // Asked in the project's own chat: the lead is told which project its tools read.
  const { text, calls } = await askLead("What does src/math.js export? One line.", page, { project: repo });
  // What the lead's project search, or the file it opened, returned is the proof it read the file; its words must then
  // name the export.
  const searched = calls.filter(one => ["get_project_context", "read_code", "search_code"].includes(one.tool));
  if (searched.length === 0) throw new Error(`the lead didn't search the project (it called ${JSON.stringify(calls.map(one => one.tool))}); it said: ${text.slice(0, 300)}`);
  const found = searched.find(one => one.ok && /src\/math\.js/.test(one.result ?? "") && /export const add/.test(one.result ?? ""));
  if (found === undefined) throw new Error(`the project search didn't return src/math.js's export: ${JSON.stringify(searched.map(one => ({ args: one.args, ok: one.ok, message: one.message, result: one.result?.slice(0, 200) })))}`);
  if (!/\badd\b/i.test(text)) throw new Error(`the search returned add, but the answer doesn't mention it: ${text.slice(0, 300)}`);
  return { searched: found.args, answer: text.slice(0, 200) };
});

await journey("lead", REAL_MODEL, "The lead files a task from plain words, as a card you confirm (real coding agent turn)", ["The lead answers a question about the project from its files (real coding agent turn)"], async () => {
  const { reply } = await askLead("File a task in this project to add a short usage section about add() to README.md. Just file it, no need to ask.");
  const card = reply.locator('[data-view="chat-card"][data-card-kind="task"][data-card-state="pending"]').first();
  await waitFor(card, "a task card to confirm in the lead's reply", { timeoutMs: 20_000, seen: async () => `the reply “${(await reply.innerText()).replace(/\s+/g, " ").slice(0, 300)}”` });
  await card.locator("[data-card-confirm]").click();
  await until("the task card to be confirmed", async () => (await reply.locator('[data-view="chat-card"][data-card-kind="task"][data-card-state="confirmed"]').count()) > 0, { timeoutMs: 30_000 });
  const filed = rows("SELECT external_id AS id FROM task_ref WHERE filed_via = 'mate' ORDER BY id DESC LIMIT 1")[0];
  if (!filed) throw new Error("no task was filed from chat");
  return { task: filed.id };
});

// ------------------------------------------------------------------ projects, knowledge, skills, tools, models

await journey("lead", REAL_MODEL, "The lead draws a follow-up flow from plain words: it emails, waits for a reply, and nudges when none comes (real coding agent turn)", ["The lead answers a question about the project from its files (real coding agent turn)"], async () => {
  const before = rows("SELECT COALESCE(MAX(id), 0) AS id FROM flow")[0].id;
  const { reply } = await askLead("Make a flow called Quote follow-up in this project: email the customer our quote, wait 3 days for them to reply, and if they don't, send them a short reminder. Replies go to a holding step called Replied. Just draft it, no need to ask.");
  const card = await pendingCard(reply, "the flow card to confirm in the lead's reply");
  // A flow whose steps don't all fit on the card opens its review page: read there, then confirmed there.
  const review = card.locator('a[href^="/chat/action/"]');
  if (await review.count() > 0) {
    await Promise.all([page.waitForNavigation(), review.first().click()]);
    const form = page.locator("section.shared-action form");
    await form.locator('input[name="confirm"]').check();
    const password = form.locator('input[type="password"]');
    if (await password.count() > 0) await password.fill(w.passwords.alex);
    await Promise.all([page.waitForNavigation(), form.locator('button[type="submit"]').click()]);
  } else await card.locator("[data-card-confirm]").click();
  const flow = await until("the flow", async () => rows(`SELECT id, definition_json FROM flow WHERE id > ${before} ORDER BY id DESC LIMIT 1`)[0], { timeoutMs: 30_000 });
  const stages = JSON.parse(flow.definition_json).stages;
  const wait = stages.find(one => one.kind === "wait");
  if (wait === undefined || wait.wait?.for !== "reply" || wait.wait.minutes !== 3 * 24 * 60) throw new Error(`the wait step: ${JSON.stringify(wait ?? stages.map(one => one.kind))}`);
  const nudge = stages.find(one => one.id === wait.onFail);
  if (nudge?.kind !== "email") throw new Error(`with no reply it goes to: ${JSON.stringify(nudge)}`);
  if (stages.find(one => one.id === wait.next)?.kind !== "inbox") throw new Error(`a reply goes to: ${wait.next}`);
  return { steps: stages.map(one => `${one.title} (${one.kind})`).join(" → ") };
});

await journey("console", SCRIPTED, "Projects: the project is listed and opens", [], async () => {
  await page.goto(`${base}/projects`);
  // The project's row: its full path is its description's title.
  const rowOf = () => page.locator(`.k-row:has(.k-row-d [title="${repo}"])`).first();
  const row = rowOf();
  await row.waitFor({ timeout: 10_000 });
  // The project a person works in reads "Open now"; any other has an Open button.
  if (!/Open now/.test(await row.innerText())) await Promise.all([page.waitForNavigation(), row.locator('form[action="/projects/open"] button').click()]);
  await page.goto(`${base}/projects`);
  await rowOf().waitFor({ timeout: 10_000 });
  if (!/Open now/.test(await rowOf().innerText())) throw new Error("the project isn't the open one");
});

await journey("console", SCRIPTED, "A task approved with a write limit asks again before its next launch", [], async () => {
  const id = "renew-access";
  const { openStore } = await import("../dist/store.js");
  const { canonicalProfileJson, digestOf } = await import("../dist/scope.js");
  const { register } = await import("../dist/runner.js");
  const { acquire } = await import("../dist/claim.js");
  const filed = await post("/tasks/add", { id, title: "Rename the math helper", repo, "planning-policy": "choice" });
  if (filed.status >= 400) throw Error("The task could not be filed.");
  try {
    cli(["task", "hold", id, "--reason", "Test the next claim in isolation", ...auth]);
    cli(["task", "scope", id, "--goal", "Rename the helper in src/math.js.", "--acceptance", "the helper is renamed|check", ...auth]);
    const shown = cli(["task", "show", id]);
    cli(["task", "approve", id, "--yes", "--digest", shown.scope.digest, "--terms", shown.approvalTerms, ...auth]);
    const store = openStore(w.db);
    try {
      // Synthetic upgrade fixture. Both snapshots and the approved digest must agree.
      const scope = store.getScope(id);
      const profile = { ...scope.profile, writes: "workspace", fencePolicy: 2 };
      const bytes = canonicalProfileJson(profile);
      const digest = digestOf(scope, profile, store.approvedRouteOf(id));
      store.handle.prepare("UPDATE task_scope SET profile_json=?,approved_profile_json=?,digest=?,approved_digest=? WHERE task_id=?").run(bytes, bytes, digest, digest, id);
      if (!store.sealedRouteOf(id).ok) throw Error("The previous approval was invalid.");
      const now = new Date(), name = "upgrade-check";
      const runner = register(store, { name, host: name, repos: [repo], now });
      const claim = acquire(store, store.lookupRef(id).id, name, { now, token: runner.token });
      if (claim.ok || !claim.message?.includes("Approve it again") || store.getScope(id).approvedAt) throw Error("The previous approval was not withdrawn.");
      const replacement = store.getScope(id);
      if (acquire(store, store.lookupRef(id).id, name, { now, token: runner.token }).ok ||
          replacement.digest === digest || store.getScope(id).digest !== replacement.digest) throw Error("A retry bypassed or changed the approval request.");
    } finally { store.close(); }
    await page.goto(`${base}/t/${id}`);
    const form = page.locator("form[data-task-approval]");
    await waitFor(form, "Approve again");
    if (!(await page.locator("body").innerText()).includes("can use this computer and the network")) throw Error("Access was not shown before approval.");
    await shot("renew-access");
    const fresh = cli(["task", "show", id]);
    cli(["task", "approve", id, "--yes", "--digest", fresh.scope.digest, "--terms", fresh.approvalTerms, ...auth]);
    if (!rows("SELECT approved_at FROM task_scope WHERE task_id='renew-access'")[0]?.approved_at) throw Error("Fresh approval failed.");
  } finally {
    cli(["task", "state", id, "cancelled", "--reason", "End of approval journey"]);
  }
});

await journey("console", SCRIPTED, "Knowledge: instructions saved for a project are kept for future tasks", [], async () => {
  await page.goto(`${base}/settings/knowledge?repo=${encodeURIComponent(repo)}`);
  // Opened the way a person opens it: forcing every <details> open from the DOM races the page's own render on a slow
  // runner (it draws them closed again), leaving the field hidden.
  const editor = page.locator('textarea[name="instructions"]');
  await page.locator("summary", { hasText: /^(Add|Edit) instructions$/ }).first().click();
  await editor.waitFor({ state: "visible", timeout: 15_000 }).catch(async () => {
    await page.locator("summary", { hasText: /^(Add|Edit) instructions$/ }).first().click();
    await editor.waitFor({ state: "visible", timeout: 15_000 });
  });
  await editor.fill("Use plain ES modules. Every function gets a test.");
  await Promise.all([page.waitForNavigation(), page.click('button:has-text("Save instructions")')]);
  const said = await page.locator('p[role="status"]').first().innerText().catch(() => "");
  if (!/Saved for future tasks/.test(said)) throw new Error(`saving said: ${said}`);
  if (!/Every function gets a test/.test(await page.locator("body").innerText())) throw new Error("the instructions aren't shown back");
  // Library covers the projects a person has opened.
  const opened = await post("/projects/open", { path: repo });
  if (opened.status !== 303) throw new Error("opening the project returned " + opened.status);
  try { await (await import("./project-memory-journey.mjs")).checkProjectMemory(w, await alexPhone("dark")); }
  finally { await putPhoneDown(); }
});

await journey("console", SCRIPTED, "Passkeys: added in Settings at the console's public https address, then used to sign in from the button and from the Username field; removed, it stops working and signs its browser out", [], async () => {
  // Its own console, set up as a public one is: plain HTTP on this computer behind an https proxy at a name of its own.
  const at = join(w.root, "passkeys"), db = join(at, "orders.db"), secret = `alex-${randomBytes(8).toString("hex")}`, name = "console.test";
  mkdirSync(at);
  const run = (...args) => execFileSync(process.execPath, [w.bin, ...args, "--db", db], { stdio: ["ignore", "ignore", "pipe"], env: checkedEnv(process.env, { NODE_OPTIONS: "" }) });
  run("approver", "add", "alex", "--password", secret);
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", `/CN=${name}`, "-addext", `subjectAltName=DNS:${name}`, "-keyout", join(at, "key.pem"), "-out", join(at, "cert.pem")], { stdio: "ignore" });
  const inner = await freePort(), outer = await freePort(), origin = `https://${name}:${outer}`;
  const proxy = createHttpsServer({ key: readFileSync(join(at, "key.pem")), cert: readFileSync(join(at, "cert.pem")) }, (request, response) => {
    const onward = httpRequest({ host: "127.0.0.1", port: inner, path: request.url, method: request.method, headers: { ...request.headers, "x-forwarded-for": "203.0.113.10", "x-forwarded-proto": "https" } },
      answer => { response.writeHead(answer.statusCode, answer.rawHeaders); answer.pipe(response); });
    onward.on("error", () => response.destroy());
    response.on("close", () => onward.destroy());
    request.pipe(onward);
  });
  await new Promise(done => proxy.listen(outer, "127.0.0.1", done));
  const child = spawnOwned("passkey console", process.execPath, [w.bin, "serve", "--port", String(inner), "--public-url", origin, "--db", db], { env: { ...process.env, NODE_OPTIONS: "" }, stdio: "ignore" });
  const browser = await w.browser.browserType().launch(chromiumLaunchOptions({ args: [`--host-resolver-rules=MAP ${name} 127.0.0.1`, "--ignore-certificate-errors"] }, { ephemeral: true }));
  try {
    await w.until("the passkey console to answer", async () => (await fetch(`http://127.0.0.1:${inner}/healthz`)).ok, { timeoutMs: 30_000, everyMs: 250 });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, ignoreHTTPSErrors: true });
    const person = await context.newPage(), faults = [];
    person.on("pageerror", error => { if (!SKIPPED_FADE.test(String(error))) faults.push(String(error)); });
    const device = await context.newCDPSession(person);
    await device.send("WebAuthn.enable", { enableUI: false });
    const { authenticatorId } = await device.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
    const held = async () => (await device.send("WebAuthn.getCredentials", { authenticatorId })).credentials.length;
    const landed = () => person.waitForURL(url => !url.pathname.startsWith("/login"), { timeout: 20_000 });

    await person.goto(`${origin}/login?return=/settings/access`);
    await person.locator("[data-passkey-login] button").waitFor({ timeout: 10_000 });
    await person.screenshot({ path: join(w.out, "passkey-sign-in.png") });
    // A wrong password keeps the passkey on offer.
    await person.fill('input[name="name"]', "alex"); await person.fill('input[name="token"]', "not-the-password");
    await person.press('input[name="token"]', "Enter");
    await person.getByText("wrong username or password").waitFor({ timeout: 10_000 });
    await person.locator("[data-passkey-login] button").waitFor({ timeout: 10_000 });
    await person.fill('input[name="name"]', "alex"); await person.fill('input[name="token"]', secret);
    await Promise.all([landed(), person.press('input[name="token"]', "Enter")]);
    await person.locator('a[href="/settings/passkeys"]').first().click();
    const add = person.locator("form[data-add-passkey]");
    await add.waitFor({ timeout: 15_000 });
    // Sent before the page has loaded its script, a form without this puts the password in the address.
    if (await add.getAttribute("method") !== "post") throw new Error("the passkey form would send its password in the address");
    // The wrong password adds nothing, and says why where it was typed.
    await add.locator('input[name="password"]').fill("not-the-password");
    await add.locator('button[type="submit"]').click();
    await add.getByText("Enter your Toolroll password to add a passkey.").waitFor({ timeout: 10_000 });
    if (await held() !== 0) throw new Error("a wrong password still made a passkey");
    await add.locator('input[name="label"]').fill("My phone"); await add.locator('input[name="password"]').fill(secret);
    await add.locator('button[type="submit"]').click();
    await person.getByText("Added My phone. You can sign in with it from now on.").first().waitFor({ timeout: 15_000 });
    if (await held() !== 1) throw new Error("the device holds no passkey after adding one");
    await person.locator("[data-passkey]", { hasText: "My phone" }).waitFor({ timeout: 15_000 });
    await person.evaluate(() => Promise.all(document.getAnimations().filter(one => one.effect?.getComputedTiming().iterations !== Infinity).map(one => one.finished.catch(() => undefined))));
    await person.screenshot({ path: join(w.out, "passkey-settings.png"), fullPage: true });

    // From the Username field's own suggestions: the virtual device answers the quiet request as a person choosing it.
    await context.clearCookies();
    await person.goto(`${origin}/login`);
    await landed();

    // From the button, in a browser without those suggestions.
    await context.clearCookies();
    await person.addInitScript(() => { if (globalThis.PublicKeyCredential) PublicKeyCredential.isConditionalMediationAvailable = async () => false; });
    await person.goto(`${origin}/login?return=/settings/sessions`);
    await person.locator("[data-passkey-login] button").click();
    await landed();
    await person.waitForURL(`${origin}/settings/sessions`, { timeout: 20_000 });
    await person.getByText(/Passkey ·/).first().waitFor({ timeout: 15_000 });

    // Removed with the password: this browser, signed in with it, is signed out, and the key opens nothing any more.
    await person.goto(`${origin}/settings/passkeys`);
    const record = person.locator("[data-passkey]").first();
    await record.locator("summary", { hasText: "Rename or remove" }).click();
    await record.locator('input[name="label"]').fill("My phone, the one that lives by the front door");
    await record.locator('button:has-text("Rename")').click();
    await person.locator("[data-passkey]", { hasText: "by the front door" }).waitFor({ timeout: 15_000 });
    await record.locator("summary", { hasText: "Rename or remove" }).click();
    await record.locator('button:has-text("Remove")').waitFor();
    await person.screenshot({ path: join(w.out, "passkey-manage.png"), fullPage: true });
    await person.setViewportSize({ width: 1280, height: 800 });
    await person.screenshot({ path: join(w.out, "passkey-manage-wide.png"), fullPage: true });
    await person.setViewportSize({ width: 390, height: 844 });
    await record.locator('button:has-text("Remove")').click();
    const asked = person.locator('input[type="password"][name="password"]:visible').last();
    await asked.fill(secret);
    await Promise.all([person.waitForURL(url => url.pathname === "/login", { timeout: 20_000 }), asked.press("Enter")]);
    if (await held() !== 1) throw new Error("the device's own copy should still be there to try");
    await person.locator("[data-passkey-login] button").click();
    await person.getByText("That passkey didn't work here. Try again, or use your password.").waitFor({ timeout: 20_000 });
    if (!new URL(person.url()).pathname.startsWith("/login")) throw new Error(`a removed passkey landed on ${person.url()}`);
    if (faults.length > 0) throw new Error(`page errors: ${faults.join("; ")}`);
  } finally {
    await browser.close().catch(() => undefined);
    proxy.closeAllConnections(); proxy.close();
    if (child.pid !== undefined) await stopGroups([child.pid]);
  }
});

await journey("console", SCRIPTED, "Skills: a pasted skill joins the library and can be turned on", [], async () => {
  await page.goto(`${base}/settings/skills?repo=${encodeURIComponent(repo)}`);
  await page.locator("summary", { hasText: "Add a skill" }).first().click();
  const form = page.locator("form[data-skill-import]");
  await form.waitFor({ timeout: 10_000 });
  await form.locator('select[name="method"]').selectOption("paste").catch(() => undefined);
  await form.locator('textarea[name="content"]').fill("---\nname: small-commits\ndescription: Keep each commit small and focused on one change.\n---\n\n# Small commits\n\nMake one small commit per change, with a clear message.\n");
  await Promise.all([page.waitForNavigation(), form.locator('button:has-text("Add to library")').click()]);
  // The skill's record in the library (its id is skill-<sha>).
  const skillCard = () => page.locator("[data-skill-group] .k-srec[id^='skill-']").first();
  await skillCard().waitFor({ timeout: 10_000 });
  if (!/In library/.test(await skillCard().innerText())) throw new Error(`the skill reads: ${(await skillCard().innerText()).slice(0, 200)}`);
  await page.evaluate(() => { for (const one of document.querySelectorAll("details")) one.open = true; });
  await Promise.all([page.waitForNavigation(), page.locator('form[action="/settings/skills/change"] button:has-text("Enable skill")').first().click()]);
  await skillCard().waitFor({ timeout: 10_000 });
  if (!/Enabled/.test(await skillCard().innerText())) throw new Error("the skill didn't turn on");
});

await journey("console", SCRIPTED, "Tools: a project's own MCP tool is added (with your password) and tested", [], async () => {
  const echo = join(w.root, "echo-mcp.mjs");
  writeFileSync(echo, `import { createInterface } from "node:readline";
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  if (message.method === "initialize") reply(message.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "echo", version: "1" } });
  else if (message.method === "tools/list") reply(message.id, { tools: [{ name: "say", inputSchema: { type: "object" } }] });
});
`);
  await page.goto(`${base}/settings/tools?repo=${encodeURIComponent(repo)}`);
  await page.evaluate(() => { for (const one of document.querySelectorAll("details")) one.open = true; });
  const custom = page.locator("#tools-add-custom");
  await custom.locator('input[name="name"]').fill("echo");
  await custom.locator('select[name="transport"]').selectOption("stdio");
  await custom.locator('input[name="target"]').fill(`${process.execPath} ${echo}`);
  await kitSave(page, custom, { password: w.passwords.alex });
  // What the page said back: a confirmation line, or a refusal.
  const answer = () => page.locator('.k-notice.info, [role="status"], .k-notice[role="alert"]').first().innerText().catch(() => "");
  const added = await answer();
  if (!/Added/.test(added)) throw new Error(`adding said: ${added}`);
  await Promise.all([page.waitForNavigation(), page.locator('#tool-echo form button:has-text("Test")').click()]);
  const tested = await answer();
  if (!/echo works: 1 tool/.test(tested)) throw new Error(`testing said: ${tested}`);
});

async function saveModels(on, password, refused = false) {
  const form = on.locator("#models-agent");
  await form.locator('input[type="password"]').fill(password);
  const button = form.getByRole("button", { name: "Save models" });
  if (refused) {
    await button.click();
    await form.getByRole("alert").filter({ hasText: /password/i }).waitFor();
    if (await form.locator('input[type="password"]').inputValue()) throw Error("Refused password was retained");
    return;
  }
  await Promise.all([on.waitForEvent("load"), button.click()]);
  await untilHydrated(on);
  const query = new URL(on.url()).searchParams;
  if (!query.has("said")) {
    throw Error(`Unexpected model save response: ${query.get("problem") ?? query.get("said") ?? "no result"}`);
  }
}

async function inspectModels(on, name) {
  await settle(on);
  const problems = await on.evaluate(() => {
    const issues = [];
    for (const node of document.querySelectorAll("html, .so-main-content, .models, #models-agent, .step-row, .model-picker, .model-results")) {
      if (node.clientWidth && node.scrollWidth > node.clientWidth + 1) issues.push(`${node.className || node.tagName} overflows`);
    }
    if (innerWidth <= 760) {
      for (const node of document.querySelectorAll(':is(#choice, .model-picker, [role="dialog"]) :is(button, input, select, summary, [role="slider"])')) {
        const box = node.getBoundingClientRect();
        if (!box.height || node.closest("[inert]")) continue;
        if (box.width < 44 || box.height < 44 || box.left < -1 || box.right > innerWidth + 1) {
          issues.push(`${node.getAttribute("aria-label") || node.tagName}: ${box.width} × ${box.height}`);
        }
      }
    }
    return issues;
  });
  if (problems.length) throw Error(`${name}: ${problems.join(", ")}`);
  await on.screenshot({ path: join(w.out, `models-${name}.png`) });
}

// Threads requires a solo install. The ordinary console world also has Sam, so use one
// real solo console here, with password checks on. Both catalogues come from that server.
for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
  await journey("console", SCRIPTED, `Models: Single and By step at ${viewport.width} in light and dark`, [], async () => {
    const { OWNER, startFixture } = await import("./settings-journey/fixture.mjs");
    const results = [];
    for (const colorScheme of ["light", "dark"]) {
      const fixture = await startFixture({ root: w.root, kind: "models" });
      const context = await w.browser.newContext({ viewport, colorScheme });
      const on = await context.newPage();
      const name = `${viewport.width}-${colorScheme}`;
      const errors = [];
      on.on("pageerror", error => { if (!SKIPPED_FADE.test(String(error))) errors.push(error.message); });
      on.on("console", msg => { if (msg.type() === "error" && !/Failed to load resource/.test(msg.text()) && !SKIPPED_FADE.test(msg.text())) errors.push(msg.text()); });
      try {
        await watchHydration(on);
        await on.goto(`${fixture.base}/login`);
        await on.fill('[name="name"]', OWNER.name);
        await on.fill('[name="token"]', OWNER.password);
        await Promise.all([on.waitForURL(url => !url.pathname.startsWith("/login")), on.press('[name="token"]', "Enter")]);
        const url = `${fixture.base}/settings/models`;
        const read = async path => {
          const response = await on.request.get(fixture.base + path, { headers: { accept: "application/json" } });
          if (!response.ok()) throw Error(`${path}: HTTP ${response.status()}`);
          return response.json();
        };
        const saved = async () => (await read("/settings/models?format=workspace")).view.view;
        const threads = (await read("/engine/direct-chats")).models;
        const multi = threads.filter(item => item.provider === "claude" && item.efforts.length > 1);
        if (multi.length < 2) throw Error("Threads offered fewer than two Claude models with effort");
        const [initial, pick] = multi;
        const editor = on.locator("#models-agent");
        const mode = label => editor.getByRole("button", { name: label, exact: true });
        const row = key => editor.locator(`[data-model-step="${key}"]`);
        const model = key => row(key).locator("button.step-choice");
        const effort = row("build").locator("button.step-effort");
        const option = item => on.locator(`.model-option[data-provider="${item.provider}"][data-model="${item.id}"]:enabled`);
        const dialog = on.getByRole("dialog");
        const slider = dialog.getByRole("slider");
        const search = dialog.getByRole("searchbox");
        const apply = dialog.getByRole("button", { name: "Apply" });
        const requireMode = async (label, count) => {
          await mode(label).waitFor();
          if (await mode(label).getAttribute("aria-pressed") !== "true" || await editor.locator("[data-model-step]").count() !== count) throw Error(`Expected ${label} with ${count} rows`);
        };
        let reads = 0;
        on.on("request", req => { if (new URL(req.url()).pathname === "/settings/models/menus") reads++; });
        await on.route("**/settings/models/menus?*", route => route.fulfill({ status: 503, body: "Unavailable" }), { times: 1 });
        const response = await on.goto(url);
        const source = await response.text();
        if (!source.includes('data-model-step="single"') || !source.includes("Choose a model")) throw Error("Missing empty Single row on first paint");
        await untilHydrated(on);
        await requireMode("Single", 1);
        if (reads || await editor.locator('[type="submit"]').count()) throw Error("Eager menus or a clean save bar");
        await inspectModels(on, name + "-empty");
        await model("single").click();
        const retry = dialog.getByRole("button", { name: "Try again" });
        await retry.waitFor();
        await inspectModels(on, name + "-retry");
        await retry.click();
        await option(initial).click();
        await apply.click();
        await saveModels(on, OWNER.password);
        await requireMode("Single", 1);
        await inspectModels(on, name + "-single");
        const before = await saved();
        reads = 0;
        await mode("By step").click();
        await requireMode("By step", 4);
        await inspectModels(on, name + "-steps");
        await model("build").click();
        await option(pick).waitFor();
        if (viewport.width === 390 && await search.evaluate(node => node === document.activeElement)) throw Error("Opening Models raised the keyboard");
        const shown = await dialog.locator(".model-option[data-model]:enabled").evaluateAll(nodes => nodes.map(node => ({
          provider: node.dataset.provider === "antigravity" ? "gemini" : node.dataset.provider,
          id: node.dataset.model, label: node.querySelector("span").textContent,
        })));
        const names = items => items.map(item => JSON.stringify([item.provider, item.id, item.label])).sort();
        if (JSON.stringify(names(shown)) !== JSON.stringify(names(threads))) throw Error(`Build and Threads differ: ${JSON.stringify({ shown, threads: names(threads) })}`);
        await inspectModels(on, name + "-models");
        const custom = "team/" + "extended-context-".repeat(6);
        await search.fill(custom);
        const pi = dialog.getByRole("button", { name: "Pi", exact: true });
        await pi.waitFor();
        await inspectModels(on, name + "-custom");
        await pi.click();
        await dialog.waitFor({ state: "hidden" });
        if ((await editor.locator('[name="build"]').inputValue()) !== `pi|${custom}`) throw Error("Exact id was lost");
        await inspectModels(on, name + "-long");
        await model("build").click();
        await search.fill(pick.id);
        await option(pick).click();
        await slider.waitFor();
        await settle(on);
        const start = Number(await slider.getAttribute("aria-valuenow"));
        const end = start === 0 ? pick.efforts.length - 1 : 0;
        const thumb = await slider.locator(".effort-thumb").boundingBox();
        const rail = await slider.locator(".effort-rail").boundingBox();
        const y = thumb.y + thumb.height / 2;
        await on.mouse.move(thumb.x + thumb.width / 2, y);
        await on.mouse.down();
        await on.mouse.move(rail.x + (end ? rail.width : 0), y, { steps: 8 });
        await on.mouse.up();
        await dialog.locator(`[role="slider"][aria-valuenow="${end}"]`).waitFor();
        const word = await slider.getAttribute("aria-valuetext");
        await inspectModels(on, name + "-effort");
        await apply.click();
        await dialog.waitFor({ state: "hidden" });
        if (reads !== 1 || (await saved()).scope.digest !== before.scope.digest) throw Error("Apply fetched twice or saved early");
        await inspectModels(on, name + "-draft");
        await saveModels(on, OWNER.password);
        await on.reload();
        await untilHydrated(on);
        await requireMode("By step", 4);
        const after = await saved();
        const build = after.steps.find(item => item.key === "build").own;
        if (build.model !== pick.id || build.provider !== pick.provider || build.effort !== pick.efforts[end] ||
          (await model("build").innerText()).trim() !== pick.label || (await effort.innerText()).trim() !== word) throw Error("Build did not survive reload");
        const openEffort = async () => {
          await effort.click();
          await slider.waitFor();
          if (await slider.getAttribute("aria-valuetext") !== word) throw Error("Effort did not open at the saved level");
        };
        await openEffort();
        await on.keyboard.press("Escape");
        await dialog.waitFor({ state: "hidden" });
        await openEffort();
        await dialog.getByRole("button", { name: "Models", exact: true }).click();
        await search.waitFor();
        await option(pick).click();
        await slider.waitFor();
        await on.keyboard.press("Escape");
        await search.waitFor();
        await on.keyboard.press("Escape");
        await dialog.waitFor({ state: "hidden" });
        await row("repair").getByRole("button", { name: "More options for Repair" }).click();
        await dialog.getByRole("button", { name: "Large or risky tasks…" }).click();
        await option(initial).click();
        await apply.click();
        await row("repair").getByText(/Large or risky:/).waitFor();
        if (await editor.locator('[name="repair-strong"]').inputValue() !== `${initial.provider}|${initial.id}`) throw Error("Missing large repair model");
        await mode("Single").click();
        await mode("Cancel").click();
        await requireMode("By step", 4);
        await mode("Single").click();
        await saveModels(on, "wrong-password", true);
        if ((await saved()).scope.digest !== after.scope.digest) throw Error("A wrong password changed the models");
        await inspectModels(on, name + "-refused");
        await requireMode("Single", 1);
        await saveModels(on, OWNER.password);
        await requireMode("Single", 1);
        const final = await saved();
        for (const step of final.steps) {
          if (step.sizes.length || (step.key === "repair" ? step.own !== null : step.own?.model !== pick.id || step.own?.effort !== build.effort)) throw Error(`Wrong final ${step.key}`);
        }
        // Start with the actual Sized by job rows. A hidden equal plan-strong must move with Plan.
        const { starterChange, slotKey } = await import("../dist/model-choices.js");
        const fields = Object.fromEntries(starterChange("claude").map(({ slot, to }) =>
          [slotKey(slot), to ? `${to.provider}|${to.model}` : "clear"]));
        const seeded = await on.request.post(url + "/agent", {
          headers: await keyedHeaders(on, { origin: fixture.base }), maxRedirects: 0,
          form: { ...fields, csrf: final.csrf, scope: final.scope.value, digest: final.scope.digest, password: OWNER.password },
        });
        if (!seeded.headers().location?.includes("said=")) throw Error("Couldn't set up Sized by job");
        await on.goto(url);
        await untilHydrated(on);
        await requireMode("By step", 4);
        await model("plan").click();
        // The saved exact id takes its alias's place in the list: one row for the model, not two.
        const exact = fields.build.split("|")[1];
        await option({ ...pick, id: exact }).waitFor();
        const listed = await dialog.locator("button[data-model]").filter({ hasText: pick.label }).evaluateAll(all => all.map(one => one.dataset.model));
        if (listed.length !== 1 || listed[0] !== exact) throw Error(`${pick.label} is listed as ${listed.join(", ") || "nothing"}, not once as ${exact}`);
        await option({ ...pick, id: exact }).click();
        await slider.press("End");
        await apply.click();
        await inspectModels(on, name + "-sized");
        await saveModels(on, OWNER.password);
        const { resolveRouteCandidates } = await import("../dist/agentconfig.js");
        const { recommendRoute, legOf } = await import("../dist/phase-routing.js");
        const resolved = resolveRouteCandidates(fixture.store, fixture.repo);
        if (!resolved.ok) throw Error(resolved.problem);
        const route = recommendRoute({ qualityMode: "default", evidence: [], publication: "none", overrides: [],
          candidates: resolved.candidates, size: { size: "large", risky: false, source: "heuristic", reason: "" } });
        const planner = legOf(route, "plan");
        if (planner.model !== exact || planner.effort !== pick.efforts.at(-1)) throw Error("Large tasks still use the old planner");
        // Two signed-in agents. Merely reading the suggestion leaves the saved route alone.
        const prior = await saved();
        const check = await on.request.post(fixture.base + "/engine/agents/check", {
          headers: await keyedHeaders(on, { origin: fixture.base }), form: { csrf: prior.csrf },
        });
        if (!check.ok()) throw Error("Could not check the fixture agents");
        await on.goto(url);
        await untilHydrated(on);
        const offered = await saved();
        if (prior.scope.digest !== offered.scope.digest || offered.reviewSuggestion?.provider !== "codex") throw Error("Expected a Codex offer without a model change");
        const use = mode(offered.reviewSuggestion.action);
        await use.scrollIntoViewIfNeeded();
        await inspectModels(on, name + "-review-offer");
        if (colorScheme === "dark") {
          await mode("Dismiss").click();
          await use.waitFor({ state: "hidden" });
          await on.goto(url);
          await untilHydrated(on);
          if (await use.count() || (await saved()).scope.digest !== prior.scope.digest) throw Error("Dismissal failed or changed models");
        } else {
          if (viewport.width === 390) {
            // Only the owner's Fast mode lets a signed-in session stand in for the password.
            const { setOwnerMode } = await import("../dist/owner-mode.js");
            setOwnerMode(fixture.store, "fast", OWNER.name, new Date());
            await on.reload();
            await untilHydrated(on);
            await Promise.all([on.waitForEvent("load"), use.click()]);
            await untilHydrated(on);
          } else {
            await use.press("Enter");
            await saveModels(on, "wrong-password", true);
            if ((await saved()).scope.digest !== prior.scope.digest) throw Error("A refused review choice was saved");
            await inspectModels(on, name + "-review-refused");
            await saveModels(on, OWNER.password);
          }
          const accepted = await saved();
          const review = accepted.steps.find(step => step.key === "review");
          if (accepted.reviewSuggestion || review.own?.provider !== "codex" || review.own.model !== offered.reviewSuggestion.model ||
              review.slots[0].own?.provider !== "claude" || accepted.steps.find(step => step.key === "build").effective.provider !== "claude") {
            throw Error("Only the default reviewer should have changed");
          }
          await inspectModels(on, name + "-review-saved");
        }
        if (errors.length) throw Error(errors.join("\n"));
        results.push({ colorScheme, models: shown.length, build: pick.label, effort: word, largePlan: planner.model });
      } finally {
        await context.close();
        await fixture.close();
      }
    }
    return results;
  });
}

await journey("console", SCRIPTED, "Models: Check now reads the live model lists", [], async () => {
  await watchHydration(page); await page.goto(`${base}/settings/models`); await untilHydrated(page);
  await Promise.all([page.waitForNavigation(), page.click('form[action="/settings/models/check"] button')]);
  // The page that loads draws its answer a moment after the load: wait for the line, don't read it once.
  const line = () => page.locator('p[role="status"]').first().innerText().catch(() => "");
  const said = await until("checking to say Checked", async () => { const text = await line(); return text.startsWith('Checked.') ? text : false; }, { timeoutMs: 15_000, everyMs: 200,
    // A list that couldn't be read comes back as a problem, not a status line: say which.
    seen: async () => new URL(page.url()).searchParams.get("problem") ?? await line() });
  return { said };
});

// ------------------------------------------------------------------ old routine links, settings, search, signing out

// Compare the painted elements and their tokens against the source palette in both schemes.
await journey("console", SCRIPTED, "Themes: each theme repaints the window, cards, text and borders in light and dark, not just the accent", [], async () => {
  // The themes and the colors each must paint come from the generator itself (scripts/design-tokens.mjs), not a copy.
  const { loadThemes, derivedChrome } = await import("./design-tokens.mjs");
  const files = readdirSync(new URL("../design/themes/", import.meta.url)).filter(file => file.endsWith(".json"));
  const themes = loadThemes().filter(one => one.id !== "system");
  if (files.length !== 10 || themes.length !== 10) throw new Error(`expected the 10 themes in design/themes, found ${files.length} files and ${themes.length} themes`);
  await watchHydration(page);
  await page.goto(`${base}/settings/general#appearance`);
  await untilHydrated(page);
  const option = (group, name) => page.getByRole("group", { name: group, exact: true }).getByRole("button", { name, exact: true });
  const theme = name => page.getByRole("radiogroup", { name: "Theme" }).getByRole("radio", { name, exact: true });
  const choose = async control => {
    const [saved] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === "/settings/appearance" && r.request().method() === "POST"),
      control.click(),
    ]);
    if (!saved.ok() || !(await saved.json()).saved) throw new Error("Appearance didn't save");
  };
  const { colors } = JSON.parse(readFileSync(new URL("../design/tokens.json", import.meta.url), "utf8"));
  const ROLES = {
    window: { color: "surface.window", element: [".so-rail", "background-color"] },
    card: { color: "surface.cell", element: [".so-main-column", "background-color"] },
    text: { color: "text.primary", element: [".so-workspace", "color"] },
    border: { color: "separator", element: [".k-tb", "border-bottom-color"] },
  };
  const phoneRoles = {
    window: { color: "surface.window", element: [".k-settings", "background-color"] },
    card: ROLES.card, text: ROLES.text, header: { color: "surface.cell", element: [".so-ph", "background-color"] },
  };
  const rgb = value => {
    if (value.startsWith("rgba(")) return `rgba(${value.slice(5, -1).split(",").map(Number).join(", ")})`;
    const n = parseInt(value.slice(1, 7), 16);
    return `rgb(${n >> 16}, ${(n >> 8) & 255}, ${n & 255})`;
  };
  // Settings is the same page whatever the world holds (Work and Chat change frame once there is work), freshly loaded. Every token is resolved to the
  // color it paints (a probe element resolves light-dark() for the page's scheme); an unset token resolves to nothing.
  const sample = async (targets = ROLES) => {
    await gotoSettled(page, `${base}/settings/general`);
    return page.evaluate(roles => {
      // The probe's parent has a colour no theme uses: a token that isn't a colour makes the probe inherit it, never a
      // colour that happens to match.
      const holder = document.createElement("div"), probe = document.createElement("div");
      holder.style.color = "rgb(1, 2, 3)";
      holder.append(probe);
      document.body.append(holder);
      const resolve = name => {
        if (getComputedStyle(document.documentElement).getPropertyValue(name).trim() === "") return "unset";
        probe.style.color = `var(${name})`;
        const got = getComputedStyle(probe).color;
        return got === "rgb(1, 2, 3)" ? `not a color (${getComputedStyle(document.documentElement).getPropertyValue(name).trim()})` : got;
      };
      // Seen: displayed, not hidden or transparent, and for a border, drawn (a width and a style).
      const unseen = (el, prop) => {
        const style = getComputedStyle(el), box = el.getBoundingClientRect();
        if (box.width === 0 || box.height === 0 || style.display === "none" || style.visibility !== "visible" || Number(style.opacity) === 0) return "hidden";
        if (prop.startsWith("border-bottom") && (parseFloat(style.borderBottomWidth) === 0 || style.borderBottomStyle === "none")) return "no border drawn";
        return null;
      };
      const read = Object.fromEntries(Object.entries(roles).map(([role, { element: [selector, prop], color }]) => {
        const el = document.querySelector(selector);
        const why = el && unseen(el, prop);
        return [role, {
          element: !el ? `no ${selector}` : why ? `${why}: ${selector}` : getComputedStyle(el).getPropertyValue(prop),
          token: resolve("--tr-" + color.replace(".", "-")),
        }];
      }));
      if (document.documentElement.dataset.theme === "system") {
        for (const [role, native] of Object.entries({
          "surface-input": "surface-field", "code-bg": "surface-field", "composer-control": "surface-raised",
          "text-muted": "text-secondary", "text-placeholder": "text-secondary", "nav-text": "text-secondary", "nav-hover": "surface-raised",
        })) {
          const color = resolve("--tr-" + role);
          if (!color.startsWith("rgb") || color !== resolve("--tr-" + native)) throw new Error(`System ${role} is ${color}, expected ${native}`);
        }
      }
      holder.remove();
      return { look: [document.documentElement.dataset.theme, document.documentElement.dataset.scheme], read };
    }, targets);
  };
  const checkSystem = (mode, roles, sample) => {
    if (sample.look.join("/") !== `system/${mode}`) throw new Error(`Settings shows ${sample.look.join("/")} after choosing System in ${mode}`);
    for (const [role, values] of Object.entries(sample.read)) for (const [probe, value] of Object.entries(values)) {
      const expected = rgb(colors[roles[role].color].web[mode]);
      if (value !== expected) throw new Error(`System (${mode}): ${role} ${probe} reads ${value}, expected ${expected}`);
    }
  };
  const failed = [], seen = {};
  for (const scheme of ["Light", "Dark"]) {
    const mode = scheme.toLowerCase();
    await page.goto(`${base}/settings/general#appearance`);
    await untilHydrated(page);
    await choose(option("Color scheme", scheme));
    await choose(theme("System"));
    const system = await sample();
    await shot(`theme-system-${mode}`);
    checkSystem(mode, ROLES, system);
    const desktop = page.viewportSize();
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      checkSystem(mode, phoneRoles, await sample(phoneRoles));
      await shot(`theme-system-phone-${mode}`);
    } finally {
      if (desktop) await page.setViewportSize(desktop);
    }
    for (const one of themes) {
      await page.goto(`${base}/settings/general#appearance`);
      await untilHydrated(page);
      await choose(theme(one.name));
      const got = await sample();
      seen[`${one.name} ${scheme}`] = got.read;
      await shot(`theme-${one.id}-${mode}`);
      // The page sampled must be the theme just saved, in the scheme chosen: never a reload of an earlier one.
      if (got.look.join("/") !== `${one.id}/${mode}`) { failed.push(`${one.name} (${scheme}): Work shows ${got.look.join("/")}`); continue; }
      const want = { ...one[mode], ...derivedChrome(one[mode], mode) };
      // Featured themes paint the canvas on paper and raise the dark rail. Keep
      // checking the original window and cell tokens independently of the elements.
      const featured = one.id === "slate-glass" || one.id === "obsidian-ink";
      for (const [role, values] of Object.entries(got.read)) {
        for (const [probe, value] of Object.entries(values)) {
          const surface = featured && probe === "element";
          const color = surface && role === "card" ? "surface.content"
            : surface && role === "window" && mode === "dark" ? "surface.cell" : ROLES[role].color;
          const expected = rgb(want[color]);
          const what = `${one.name} (${scheme}): ${role} ${probe === "element" ? ROLES[role].element.join(" ") : probe}`;
          if (value !== expected) failed.push(`${what} is ${value}, expected ${expected} (${color})`);
          else if (value === system.read[role][probe] &&
            !(one.id === "obsidian-ink" && mode === "dark" && role === "text" && value === rgb("#f5f5f7"))) failed.push(`${what} stays ${value}, as in System`);
        }
      }
    }
  }
  await page.goto(`${base}/settings/general#appearance`);
  await untilHydrated(page);
  await choose(theme("System"));
  await choose(option("Color scheme", "Auto"));
  if (failed.length > 0) throw new Error(`${failed.length} theme colors wrong:\n${failed.join("\n")}`);
  return { themes: themes.length, schemes: 2, roles: Object.keys(ROLES).length, seen };
});

await journey("console", SCRIPTED, "Scheduled work: an old link to routines lands on Flows, where schedules now live", [], async () => {
  await page.goto(`${base}/routines/1`);
  if (new URL(page.url()).pathname !== "/flows") throw new Error(`an old routine link landed on ${page.url()}`);
  return { landed: new URL(page.url()).pathname };
});

await journey("pages", SCRIPTED, "Settings: the color scheme, theme and accent persist across pages", [], async () => {
  await watchHydration(page);
  await page.goto(`${base}/settings/general#appearance`);
  await untilHydrated(page);
  const option = (group, name) => page.getByRole("group", { name: group, exact: true }).getByRole("button", { name, exact: true });
  const theme = name => page.getByRole("radiogroup", { name: "Theme" }).getByRole("radio", { name, exact: true });
  const choose = async control => {
    const [saved] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === "/settings/appearance" && r.request().method() === "POST"),
      control.click(),
    ]);
    if (!saved.ok() || !(await saved.json()).saved) throw new Error("Appearance didn't save");
  };
  await choose(option("Color scheme", "Dark"));
  await choose(theme("Fern Print"));
  await choose(option("Accent", "Theme"));
  await page.goto(`${base}/chat`);
  const look = await page.locator("html").evaluate(el => [el.dataset.scheme, el.dataset.theme, el.dataset.accent]);
  if (look.join("/") !== "dark/fern-print/theme") throw new Error(`Chat opened with ${look.join("/")}`);
  await page.goto(`${base}/settings/general#appearance`);
  await untilHydrated(page);
  if (await theme("Fern Print").getAttribute("aria-checked") !== "true") throw new Error("The saved theme wasn't selected");
  await choose(theme("System"));
  await choose(option("Color scheme", "Auto"));
});

await journey("pages", SCRIPTED, "Search finds the project and a task", [], async () => {
  // Give the pages-only group a task whose project matches but whose title does not.
  cli(["task", "add", "Review receipt totals", "--id", "receipt-totals", "--repo", repo, ...auth]);
  // Search is left off pages that show a password field; Flows has none.
  await page.goto(`${base}/flows`);
  // The rail's Search (⌘K) opens the panel in place.
  await page.click("[data-rail-search]");
  const box = page.locator('.so-cmdk input[type="search"]');
  await box.waitFor({ timeout: 5000 });
  await box.fill("shop");
  // The ranked list mixes kinds. Check the two actual matches instead of a group heading.
  const results = page.getByRole("listbox", { name: "Results" });
  await results.getByRole("option", { name: /^shop\s*Project$/i }).waitFor({ timeout: 5000 });
  await results.getByRole("option", { name: /Review receipt totals.*receipt-totals/i }).waitFor({ timeout: 5000 });
  await page.keyboard.press("Escape");
  await page.locator(".so-cmdk").waitFor({ state: "detached", timeout: 5000 });
});

await journey("pages", SCRIPTED, "The menu changes pages in place: Work and Projects open with no page load, a link rested on is read ahead, and Back returns in place", [], async () => {
  await page.goto(`${base}/agents`);
  await page.waitForSelector("#workspace-main");
  // A mark on this document: a page load would lose it.
  await page.evaluate(() => { window.__sameDocument = true; });
  const same = () => page.evaluate(() => window.__sameDocument === true).catch(() => false);
  const at = path => new URL(page.url()).pathname === path;
  const reads = [];
  const heard = request => { const purpose = request.headers()["x-toolroll-read"]; if (purpose === "prefetch" || purpose === "navigate") reads.push(`${purpose} ${new URL(request.url()).pathname}`); };
  page.on("request", heard);
  try {
    await page.locator('.so-rail a.so-nav[href="/"]:visible').first().click();
    await until("Work to open in place", async () => at("/") && await same() && reads.includes("navigate /"), { timeoutMs: 10_000, everyMs: 200 });
    // Resting on a link reads its page ahead; the click then shows it at once and the ordinary read confirms it.
    const projects = page.locator('a[href="/projects"]:visible').first();
    await projects.hover();
    await until("Projects to be read ahead", async () => reads.includes("prefetch /projects"), { timeoutMs: 10_000, everyMs: 100 });
    await projects.click();
    await until("Projects to open in place and be confirmed", async () => at("/projects") && await same() && reads.includes("navigate /projects")
      && await page.evaluate(() => document.querySelector("#workspace-main [inert]") === null && !document.getElementById("workspace-main")?.hasAttribute("data-so-provisional")), { timeoutMs: 10_000, everyMs: 200 });
    await page.goBack();
    await until("Back to return to Work in place", async () => at("/") && await same(), { timeoutMs: 10_000, everyMs: 200 });
    // Nothing of the move is left behind.
    await until("the page change to settle", async () => page.evaluate(() => !/so-nav/.test(document.documentElement.className) && document.querySelector("[data-so-loading], [data-so-pressed]") === null), { timeoutMs: 5_000, everyMs: 200 });
  } finally { page.off("request", heard); }
});

await journey("pages", SCRIPTED, "A task with an open question opens in place, on desktop and on a phone, and its answer is sent in place; its result opens in place too, and its review keeps its section, pin and note across Back and a reload", [], async () => {
  const id = "modulo";
  // The first build stops on a question; the build the answer admits finishes.
  script(
    { role: "builder", when: [/modulo/], times: 1, answer: { park: { question: "Should modulo of a negative number be negative?", recap: "The plan doesn't say what modulo(-7, 3) is.",
      options: [{ id: "a", label: "Keep the sign", consequence: "modulo(-7, 3) is -1.", reversible: true }, { id: "b", label: "Always positive", consequence: "modulo(-7, 3) is 2.", reversible: true }], recommendation: "a" } } },
    { role: "builder", when: [/modulo/], answer: { files: {
      "src/math.js": "export const add = (a, b) => a + b;\nexport const modulo = (a, b) => a % b;\n",
      "test/math.test.js": "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add, modulo } from '../src/math.js';\n\ntest('adds', () => assert.equal(add(2, 3), 5));\ntest('modulo keeps the sign', () => assert.equal(modulo(-7, 3), -1));\n",
    }, conclusion: "Added modulo(a, b), which keeps the sign, with a test." } },
  );
  cli(["task", "add", "Add a modulo function", "--id", id, "--repo", repo, ...auth]);
  cli(["task", "scope", id, "--goal", "Add modulo(a, b) to src/math.js with a test in test/math.test.js.", "--acceptance", "modulo works|check", ...auth]);
  const shownNow = cli(["task", "show", id]);
  cli(["task", "approve", id, "--yes", "--digest", shownNow.scope.digest, "--terms", shownNow.approvalTerms, ...auth]);
  const asked = await until("the builder's question", async () => rows(`SELECT d.id, d.run FROM decision d JOIN run r ON r.id = d.run JOIN task_ref t ON t.id = r.task_ref WHERE t.external_id = '${id}' AND d.state = 'open'`)[0], { timeoutMs: 180_000, everyMs: 500 });
  const list = `${base}/?view=needs-you`;
  const same = on => on.evaluate(() => window.__sameDocument === true).catch(() => false);
  const says = async on => (await on.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 500);
  const at = (on, path) => new URL(on.url()).pathname === path;
  const card = on => on.locator(`[data-decision-id="${asked.id}"]`);
  // Work shows one decision card on a phone. Its question and the task it belongs to have distinct links.
  const openFromList = async (on, who) => {
    await on.goto(list);
    const panel = on.locator(`[data-card="${id}"]`);
    if (who === "phone") {
      const question = panel.locator(`a[href="/d/${asked.id}"]`);
      await waitFor(question, `${id} decision in Work`, { timeoutMs: 15_000, seen: () => says(on) });
      await question.click();
      await waitFor(on.locator(`form[action="/d/${asked.id}/answer"]`), "the open question", { timeoutMs: 15_000, seen: () => says(on) });
      await on.goBack();
    } else {
      await on.locator(`[data-row="${id}"] a.k-row-t:visible`).first().click();
    }
    const taskLink = panel.locator(`a[data-work-open][href="/t/${id}"]`);
    await waitFor(taskLink, `${id} in Work (${who})`, { timeoutMs: 15_000, seen: () => says(on) });
    await on.evaluate(() => { window.__sameDocument = true; });
    await taskLink.click();
    await until(`${id} to open (${who})`, async () => at(on, `/t/${id}`), { timeoutMs: 15_000, everyMs: 200, seen: () => says(on) });
  };
  const phone = await alexPhone();
  for (const [who, on] of [["phone", phone], ["desktop", page]]) {
    await openFromList(on, who);
    await until(`the question on ${id}'s page, in place (${who})`, async () => await same(on) && await card(on).locator("form.decide-inline button").first().isVisible().catch(() => false)
      && await on.evaluate(() => !document.getElementById("workspace-main")?.hasAttribute("data-so-provisional")), { timeoutMs: 15_000, everyMs: 200, seen: () => says(on) });
    if (who === "phone") {
      await on.screenshot({ path: join(w.out, "task-question-phone.png") });
      await on.goBack();
      await until("Back to return to Work in place (phone)", async () => at(on, "/") && await same(on), { timeoutMs: 10_000, everyMs: 200 });
    }
  }
  await putPhoneDown();
  await shot("task-question-in-place");
  await page.emulateMedia({ colorScheme: "dark" });
  await shot("task-question-in-place-dark");
  await page.emulateMedia({ colorScheme: "light" });
  // The answer: one POST, the page stays, and the question is answered where it stood.
  const posts = [];
  const heard = request => { if (request.method() === "POST") posts.push(new URL(request.url()).pathname); };
  page.on("request", heard);
  try {
    // Let the real POST follow its redirect, but keep the response from the submit handler until the live
    // update has removed the whole card. Other fetches, including the live read, pass straight through.
    const gate = await page.evaluateHandle(path => {
      const original = window.fetch;
      const { promise, resolve } = Promise.withResolvers();
      const hold = { landed: false, release: () => { window.fetch = original; resolve(); } };
      window.fetch = async (input, init) => {
        const response = await original(input, init);
        if (init?.method === "POST" && new URL(input, location.href).pathname === path) {
          hold.landed = true;
          await promise;
        }
        return response;
      };
      return hold;
    }, `/d/${asked.id}/answer`);
    const task = page.locator(`[data-task-page="${id}"]`);
    const told = task.locator(".so-question-told");
    try {
      await card(page).locator("form.decide-inline button").first().click();
      await until("the answer to be recorded", async () => rows(`SELECT state FROM decision WHERE id = ${asked.id}`)[0]?.state === "answered", { timeoutMs: 15_000, everyMs: 200, seen: () => says(page) });
      await until("the live update to remove the question while the answer response waits", async () =>
        await gate.evaluate(hold => hold.landed) && await task.isVisible() && await card(page).count() === 0, { timeoutMs: 15_000, everyMs: 200, seen: () => says(page) });
      if (await told.count() !== 0) throw new Error("The task confirmed the answer before its response arrived");
    } finally {
      await gate.evaluate(hold => hold.release());
      await gate.dispose();
    }
    await until("the card to say the agent has the answer", async () => await told.count() === 1 && await told.isVisible()
      && /has your answer\s+Keep the sign$/.test(await told.innerText()), { timeoutMs: 5_000, everyMs: 50, seen: () => says(page) });
    await shot("task-question-answered");
    await until("the answer form to leave the page", async () => (await card(page).locator("form.decide-inline").count()) === 0, { timeoutMs: 15_000, everyMs: 200, seen: () => says(page) });
    if (!(await same(page)) || !at(page, `/t/${id}`)) throw new Error(`answering the question loaded a page: ${page.url()}`);
    const sent = posts.filter(one => one.startsWith("/d/"));
    if (sent.length !== 1 || sent[0] !== `/d/${asked.id}/answer`) throw new Error(`answering posted: ${sent.join(", ") || "nothing"}`);
  } finally { page.off("request", heard); }
  const answered = rows(`SELECT answered_by, answered_via FROM decision WHERE id = ${asked.id}`)[0];
  if (answered?.answered_by !== "alex" || answered.answered_via !== "web") throw new Error(`the answer wasn't recorded as yours: ${JSON.stringify(answered)}`);
  await page.goBack();
  await until("Back to return to Work in place", async () => at(page, "/") && await same(page), { timeoutMs: 10_000, everyMs: 200 });
  // The build the answer admits finishes. A task showing a result opens in place too: the app runs the result's review
  // itself (docs/plans/task-page-in-app.md, C2).
  await until(`${id} to be built`, async () => { const one = latestBuild(id); return one && one.id > asked.run && one.finished_at ? one.outcome === "built" : false; }, { timeoutMs: 300_000, everyMs: 1000, seen: () => JSON.stringify(latestBuild(id)) });
  await until(`${id}'s result on its page`, async () => { await page.goto(`${base}/t/${id}`); return (await page.locator("[data-result-decision]").count()) > 0; }, { timeoutMs: 120_000, everyMs: 2000 });
  await page.goto(`${base}/?view=all`);
  const row = page.locator(`[data-row="${id}"] a.k-row-t:visible`).first();
  await waitFor(row, `${id} in Work`, { timeoutMs: 15_000, seen: () => says(page) });
  await page.evaluate(() => { window.__sameDocument = true; });
  await row.click();
  await page.locator("[data-work-panel] [data-work-open]").first().click();
  const settled = on => on.evaluate(() => !document.getElementById("workspace-main")?.hasAttribute("data-so-provisional"));
  await until(`${id}'s result to open in place`, async () => at(page, `/t/${id}`) && await same(page) && (await page.locator("[data-result-decision]").count()) > 0 && await settled(page),
    { timeoutMs: 15_000, everyMs: 200, seen: () => says(page) });
  // A section of the result: shown at once, named in the address, and no page is loaded for it.
  const section = () => { const url = new URL(page.url()); return url.searchParams.get("section") ?? url.searchParams.get("tab"); };
  await page.locator('a[data-result-tab="changes"]').click();
  await until("the Changes section, named in the address", async () => section() === "changes" && await page.locator('[data-result-view="changes"]').isVisible() && await same(page), { timeoutMs: 10_000, everyMs: 200, seen: () => page.url() });
  // A line of the change, pinned: the feedback form opens on it, and a note typed there is kept as a draft.
  await page.locator('button[data-diff-mode="annotate"]').first().click();
  // A changed file after the first is listed until opened, then read from its run (render-results.ts reviewDiffHtml
  // `lazy`, browser/lazy-diff.ts): its lines arrive in place and a pin there names that file, as in the first.
  const later = page.locator('[data-result-view="changes"] details.diff-file[data-diff-lazy]').first();
  await waitFor(later, "a later changed file, listed until it is opened", { timeoutMs: 10_000, seen: () => says(page) });
  const laterPath = (await later.locator(".diff-file-name").innerText()).trim();
  if ((await later.locator("button.pick-line").count()) !== 0) throw new Error(`${laterPath} came with its lines before it was opened`);
  await later.locator("summary").click();
  const laterPin = later.locator("button.pick-line:visible").first();
  await waitFor(laterPin, `${laterPath}'s lines, read when it was opened`, { timeoutMs: 10_000, seen: () => says(page) });
  await laterPin.click();
  await until(`the pin in ${laterPath} to name it`, async () => await page.locator('#comment-form [name="path"]').inputValue() === laterPath
    && /^[1-9][0-9]*$/.test(await page.locator('#comment-form [name="line"]').inputValue()), { timeoutMs: 10_000, everyMs: 200, seen: async () => page.locator('#comment-form [name="path"]').inputValue() });
  await page.locator("button.pick-line:visible").first().click();
  const note = page.locator('#comment-form textarea[name="note"]');
  await waitFor(note, "the feedback form, opened by the pin", { timeoutMs: 10_000, seen: () => says(page) });
  const pinned = await page.locator('#comment-form [name="line"]').inputValue();
  if (!/^[1-9][0-9]*$/.test(pinned)) throw new Error(`the pin named line "${pinned}"`);
  const words = "Say what modulo of zero is.";
  await note.fill(words);
  /** The review as it was left: its section, its pin and its note. */
  const kept = async how => until(`the review as it was left (${how})`, async () => at(page, `/t/${id}`) && section() === "changes" && await page.locator('[data-result-view="changes"]').isVisible().catch(() => false)
    && await note.isVisible().catch(() => false) && await note.inputValue() === words && await page.locator('#comment-form [name="line"]').inputValue() === pinned,
    { timeoutMs: 15_000, everyMs: 200, seen: async () => `${page.url()} · ${await note.inputValue().catch(() => "no note box")}` });
  // Back and Forward: both in place, and the review is as it was left.
  await page.goBack();
  await until("Back to return to Work in place (from the result)", async () => at(page, "/") && await same(page), { timeoutMs: 10_000, everyMs: 200 });
  await page.goForward();
  await kept("Forward");
  if (!(await same(page))) throw new Error("Forward to the result loaded a page");
  // A reload is a page load, and the review is still as it was left.
  await page.reload();
  await kept("a reload");
  if (await same(page)) throw new Error("the reload kept the document");
  // Leaving through one of the result's own forms is an ordinary form post: Accept finishes the task. The completion is
  // the result's one exact-receipt /complete form, after the evidence.
  await page.evaluate(() => { window.__sameDocument = true; });
  const looksRight = await page.locator("[data-check-item] button[data-looks-right]:visible").all();
  if (looksRight.length > 0) {
    if ((await page.locator(`[data-task-status] form[action="/t/${id}/complete"]`).count()) !== 0) throw new Error("the status box offered the completion before your own check was answered");
    if (await page.locator("[data-ink-act=accept]").count()) throw new Error("Accept was primary before your check was answered");
  }
  for (const looks of looksRight) await looks.click();
  const done = await theCompletion(page, id, "after your checks");
  const completedFrom = { place: done.place, label: done.label, yourChecks: looksRight.length };
  const posts2 = [];
  const counted = request => { if (request.method() === "POST") posts2.push(new URL(request.url()).pathname); };
  page.on("request", counted);
  try {
    await Promise.all([page.waitForNavigation(), done.button.click()]);
  } finally { page.off("request", counted); }
  if (!posts2.includes(`/t/${id}/complete`)) throw new Error(`accepting posted: ${posts2.join(", ") || "nothing"}`);
  await until(`${id} to read complete`, async () => (await page.locator('[data-task-status][data-work-status="assignment-complete"]').count()) > 0, { timeoutMs: 15_000, everyMs: 500, seen: () => says(page) });
  return { completedFrom };
});

// ------------------------------------------------------------------ code in flows

let codeFlow = null;
await journey("flows", SCRIPTED, "Code steps: a Python file and a Node script get the card, pass on what they print, pick the next zone, and get a secret", [], async () => {
  codeFlow = await newFlow("Leads", [
    { ...none, id: "size", title: "Size it up", kind: "check", script: "size", runIn: "folder", routes: [{ answer: "Big", to: "call" }, { answer: "Small", to: "note" }], zone: zone(0), next: null, onFail: "inbox" },
    { ...none, id: "call", title: "Call them", kind: "inbox", zone: zone(360), next: null, onFail: null },
    { ...none, id: "note", title: "Write it down", kind: "check", script: "note", runIn: "folder", secrets: ["CRM_KEY"], zone: zone(360, 380), next: "done", onFail: "inbox" },
    { ...none, id: "inbox", title: "Inbox", kind: "inbox", zone: zone(0, 380), next: null, onFail: null },
    { ...none, id: "done", title: "Done", kind: "done", zone: zone(720, 380), next: null, onFail: null },
  ], "size");
  // The two scripts, made on the Scripts panel: a Python file already in the project, and a Node script written there.
  const saveScript = async ({ name, about, language, file, body }) => {
    // The Scripts drawer stays open after a save (the page behind it is inert): open it only when it's closed.
    if (!(await page.locator("[data-flow-scripts]").isVisible())) await page.click("[data-open-scripts]");
    // With no scripts yet the panel opens on a new one; otherwise "New script" does.
    if (!(await page.locator("[data-script-form]").isVisible())) await page.click('[data-flow-scripts] button:has-text("New script")');
    const form = page.locator("[data-script-form]");
    await form.locator("label").filter({ hasText: /^Name/ }).locator("input").fill(name);
    await form.locator("label").filter({ hasText: "What it checks or does" }).locator("input").fill(about);
    await form.locator('select[aria-label="Language"]').selectOption(language);
    if (file !== undefined) {
      await form.locator('select[aria-label="Runs"]').selectOption("file");
      await form.locator("label").filter({ hasText: /^File/ }).locator("input").fill(file);
    } else {
      await form.locator('select[aria-label="Runs"]').selectOption("here");
      await form.locator("label").filter({ hasText: /^Script/ }).locator("textarea").fill(body);
    }
    await form.locator('button:has-text("Save script")').click();
    await until(`the ${name} script to be saved`, async () => (await flowView(codeFlow)).scripts.some(one => one.name === name), { timeoutMs: 15_000, everyMs: 500 });
    // The server has it before the answer reaches the drawer (Save stays busy until then): wait for the drawer to close
    // this form, or the next script is typed into this one's form just before it goes away (release check 3301).
    await form.waitFor({ state: "hidden", timeout: 15_000 });
  };
  await saveScript({ name: "size", about: "Sizes up a lead", language: "python", file: "scripts/size.py" });
  await saveScript({ name: "note", about: "Writes the lead down", language: "node", body: "import { readFileSync } from 'node:fs';\nconst { card, outputs } = JSON.parse(readFileSync(0, 'utf8'));\nconsole.log(`Noted ${card.title} (${outputs.size.text}) with ${process.env.CRM_KEY}`);" });
  // Close the drawer (Escape, as a person would) so the page behind is live again.
  await page.keyboard.press("Escape");
  await page.locator("[data-flow-scripts]").waitFor({ state: "hidden", timeout: 10_000 });
  // A card before the secret is saved: it waits, saying which.
  await addCard("Bakery down the road", "Two people");
  const waiting = await until("the card to wait for its secret", async () => (await flowView(codeFlow)).cards.find(one => one.title === "Bakery down the road" && one.stage === "note" && /CRM_KEY/.test(one.waiting ?? "")), { timeoutMs: 90_000, everyMs: 2000 });
  // The secret, saved on the zone's Secrets box (a value made now, never written out).
  const secret = `crm-${randomBytes(8).toString("hex")}`;
  const kept = await post(`/flows/${codeFlow}/secrets`, { name: "CRM_KEY", value: secret });
  if (kept.status !== 200) throw new Error(`the secret wasn't saved: ${kept.body}`);
  const small = await until("the small lead to be written down", async () => (await flowView(codeFlow)).cards.find(one => one.title === "Bakery down the road" && one.state === "done"), { timeoutMs: 90_000, everyMs: 2000 });
  // Text that would do something if it were ever part of a command.
  const marker = join(w.root, "pwned");
  await addCard(`Acme wants a demo $(touch ${marker})`, null);
  const big = await until("the big lead to reach Call them", async () => (await flowView(codeFlow)).cards.find(one => one.title.startsWith("Acme") && one.stage === "call"), { timeoutMs: 90_000, everyMs: 2000 });
  const problems = [];
  const said = id => small.outputs.find(one => one.stage === id)?.text ?? "";
  if (said("size") !== "Bakery down the road looks small") problems.push(`size printed ${said("size")}`);
  if (said("note") !== "Noted Bakery down the road (Bakery down the road looks small) with [secret]") problems.push(`note printed ${said("note")}`);
  if (big.outputs.find(one => one.stage === "size")?.text !== `Acme wants a demo $(touch ${marker}) looks big`) problems.push("the big lead's size wasn't passed on");
  if (existsSync(marker)) problems.push("card text ran as a command");
  const logs = rows(`SELECT log FROM flow_step_run r JOIN flow_card c ON c.id = r.card WHERE c.flow = ${codeFlow}`).map(one => one.log ?? "").join("\n");
  if (logs.includes(secret) || JSON.stringify(await flowView(codeFlow)).includes(secret)) problems.push("the secret reached a log or the page");
  if (problems.length > 0) throw new Error(problems.join("; "));
  await page.reload(); await page.waitForSelector("[data-zone]");
  await shot("code-steps");
  return { waited: waiting.waiting, small: said("note"), big: big.stage };
});

await journey("flows", SCRIPTED, "A schedule runs a script and makes a card of each item it prints, once (Run now)", ["Code steps: a Python file and a Node script get the card, pass on what they print, pick the next zone, and get a secret"], async () => {
  await page.click("[data-open-scripts]");
  if (!(await page.locator("[data-script-form]").isVisible())) await page.click('[data-flow-scripts] button:has-text("New script")');
  const form = page.locator("[data-script-form]");
  await form.locator("label").filter({ hasText: /^Name/ }).locator("input").fill("new-leads");
  await form.locator("label").filter({ hasText: "What it checks or does" }).locator("input").fill("Lists new leads");
  await form.locator('select[aria-label="Language"]').selectOption("python");
  await form.locator("label").filter({ hasText: /^Script/ }).locator("textarea").fill("import json\nfor n in (1, 2):\n    print(json.dumps({'title': f'Lead {n} from the CRM', 'key': n}))");
  await form.locator('button:has-text("Save script")').click();
  await until("the new-leads script", async () => (await flowView(codeFlow)).scripts.some(one => one.name === "new-leads"), { timeoutMs: 15_000, everyMs: 500 });
  // The Scripts drawer stays open after a save; close it so the Triggers button behind it is live.
  await page.keyboard.press("Escape");
  await page.locator("[data-flow-scripts]").waitFor({ state: "hidden", timeout: 10_000 });
  // The trigger, through the Triggers panel: a schedule that makes a card for each item the script prints.
  await page.click("[data-open-triggers]");
  if (!(await page.locator("[data-add-trigger] select").first().isVisible())) await page.getByText("Add a trigger", { exact: true }).click();
  await page.locator("[data-add-trigger] select").first().selectOption("schedule");
  await page.locator("[data-add-trigger] label").filter({ hasText: /^When/ }).locator("input").fill("every 6 hours");
  await page.locator('select[aria-label="Makes"]').selectOption("script");
  await page.locator('[data-add-trigger] select[aria-label="Script"]').selectOption("new-leads");
  await page.locator('[data-add-trigger] button:has-text("Add trigger")').click();
  const trigger = await until("the trigger", async () => (await flowView(codeFlow)).triggers.find(one => one.kind === "schedule" && one.state === "active"), { timeoutMs: 15_000, everyMs: 500 });
  // Run now runs the script before it answers: each press is done when its answer comes back.
  for (let round = 0; round < 2; round++) {
    await Promise.all([
      page.waitForResponse(answer => answer.request().method() === "POST" && new URL(answer.url()).pathname === `/flows/${codeFlow}/triggers/${trigger.id}/check`, { timeout: 60_000 }),
      page.locator(`[data-flow-triggers] [data-trigger-row="${trigger.id}"] button:has-text("Run now")`).first().click(),
    ]);
  }
  const made = await until("two cards from the script", async () => { const cards = (await flowView(codeFlow)).cards.filter(one => /from the CRM/.test(one.title)); return cards.length >= 2 ? cards : null; }, { timeoutMs: 60_000, everyMs: 2000 });
  if (made.length !== 2) throw new Error(`the script made ${made.length} cards, not 2`);
  return { trigger: trigger.id, cards: made.map(one => one.title) };
});

// ------------------------------------------------------------------ email in, and a reply out

/** A real mail server (GreenMail in Docker) for one check: SMTP to write in with, IMAP to read anyone's inbox. support@shop.example is Settings → Email's. */
async function mailServer() {
  // Resolve each mail package's own entry from the build's install, not a hard-coded file inside it (mailparser
  // 3.10+ moved its entry to dist/, which broke a fixed path). They load before the
  // container starts, so a missing module can't leave one running.
  const fromBuild = createRequire(join(w.bin, "../../package.json"));
  const load = (name) => import(pathToFileURL(fromBuild.resolve(name)).href);
  const nodemailer = (await load("nodemailer")).default;
  const { ImapFlow } = await load("imapflow");
  const { simpleParser } = await load("mailparser");
  if (!docker) throw new Skip("Docker isn't running here, so there's no real mail server to read");
  const name = `so-e2e-greenmail-${randomBytes(3).toString("hex")}`;
  try {
    execFileSync("docker", ["run", "-d", "--name", name, "-p", "127.0.0.1:993:3993", "-p", "127.0.0.1:3025:3025", "-v", `${join(certDir, "keystore.p12")}:/keystore.p12:ro`, "-e",
      "GREENMAIL_OPTS=-Dgreenmail.setup.test.all -Dgreenmail.hostname=0.0.0.0 -Dgreenmail.users=support:mail-pass@shop.example -Dgreenmail.users.login=email -Dgreenmail.tls.keystore.file=/keystore.p12 -Dgreenmail.tls.keystore.password=e2e-keystore",
      "greenmail/standalone:2.1.3"], { stdio: "ignore", timeout: 120_000, killSignal: "SIGKILL" });
  } catch {
    // The Docker CLI ignores SIGTERM while the daemon hangs (a leftover container holding 993 or 3025 did that for
    // hours), so the limit kills it outright, and the container it made is removed.
    try { execFileSync("docker", ["rm", "-f", name], { stdio: "ignore", timeout: 60_000, killSignal: "SIGKILL" }); } catch { /* never made */ }
    throw new Skip("the mail server container couldn't start (is port 993 or 3025 taken?)");
  }
  const smtp = nodemailer.createTransport({ host: "127.0.0.1", port: 3025, secure: false, ignoreTLS: true });
  const stop = () => {
    smtp.close();
    // What the server said, kept with the run's logs (a TLS keystore it couldn't read shows only here).
    try { writeFileSync(join(w.out, `greenmail-${name}.log`), execFileSync("docker", ["logs", name], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 })); } catch { /* the logs are only a help */ }
    execFileSync("docker", ["rm", "-f", name], { stdio: "ignore", timeout: 60_000, killSignal: "SIGKILL" });
  };
  try { await until("the mail server", async () => { await smtp.verify(); return true; }, { timeoutMs: 60_000, everyMs: 2000 }); } catch (error) { stop(); throw error; }
  /** Everything in someone's inbox (GreenMail signs a person in with their address as the password). */
  const inbox = async user => {
    const box = new ImapFlow({ host: "127.0.0.1", port: 993, secure: true, auth: { user, pass: user }, logger: false, tls: { ca: readFileSync(mailCert) } });
    await box.connect();
    await box.mailboxOpen("INBOX");
    const got = [];
    for await (const message of box.fetch("1:*", { envelope: true, headers: ["in-reply-to", "references"], source: true })) {
      const parsed = await simpleParser(message.source);
      got.push({ subject: message.envelope.subject, headers: message.headers.toString(), body: parsed.text ?? "", messageId: parsed.messageId ?? null });
    }
    await box.logout();
    return got;
  };
  return { smtp, inbox, stop };
}

await journey("mail", SCRIPTED, "Email inbox: a real email becomes a card, Claude drafts a reply, the owner approves it, and it arrives in the sender's thread", [], async () => {
  const mail = await mailServer();
  const smtp = mail.smtp;
  script({ role: "draft", when: [/Refund for order 42\?/], answer: { text: "Hi Priya,\n\nSorry about the double charge on order 42. We've refunded the second charge to your card; it can take up to 5 days to show.\n\nBest,\nSupport" } });
  try {
    // Settings → Email: the mail server, and where to read mail; "Check the inbox" signs in.
    await page.goto(`${base}/settings/alerts#email`);
    await page.waitForSelector("#email-form #email-host");
    await page.fill("#email-host", "127.0.0.1"); await page.fill("#email-port", "3025"); await page.fill("#email-from", "support@shop.example");
    await page.fill("#email-password", "mail-pass"); await page.fill("#email-imap", "127.0.0.1"); await page.fill("#email-imap-port", "993");
    // Saving the mail account is a credential act: alex's password, typed in the save's popover.
    if (!(await kitSave(page, page.locator("#email-form"), { password: w.passwords.alex }))) throw new Error("Save email had nothing to save");
    await page.locator("#email details.k-disclose:has(#email-form)").evaluate(el => { el.open = true; });
    await Promise.all([page.waitForURL(url => url.pathname === "/settings/alerts" && url.searchParams.get("said")?.startsWith("Reading works:")), page.click('#email button:has-text("Check the inbox")')]);
    // What it said comes back on the page's address (and as a toast).
    const told = new URL(page.url()).searchParams.get("said") ?? "";
    if (told !== "Reading works: signed in to the inbox of support@shop.example.") throw new Error(`Check the inbox said: ${told}`);
    // A Customer replies flow (the template) with an Email inbox trigger added on its Triggers panel.
    // Flows → New → a template's page: name it, then create what it previews.
    await page.goto(`${base}/flows/new/email-replies`);
    await page.fill('form[data-gallery-use] input[name="name"]', "Support inbox");
    const id = await createGalleryFlow(page);
    await page.waitForSelector("[data-zone]");
    await page.click("[data-open-triggers]");
    if (!(await page.locator("[data-add-trigger] select").first().isVisible())) await page.getByText("Add a trigger", { exact: true }).click();
    await page.locator("[data-add-trigger] select").first().selectOption("email");
    // Mail from any sender brings in work from anyone: the trigger takes the password.
    await page.locator('[data-add-trigger] input[type="password"]').fill(w.passwords.alex);
    await page.locator('[data-add-trigger] button:has-text("Add trigger")').click();
    await until("the email trigger", async () => (await flowView(id)).triggers.some(one => one.kind === "email"), { timeoutMs: 15_000, everyMs: 500 });
    // The Triggers drawer (a kit drawer, portalled: data-view="flow-drawer").
    const checkNow = () => page.locator('[data-view="flow-drawer"] button:has-text("Check now")').first().click();
    await checkNow();
    await until("the trigger to note where the inbox stands", async () => /Watching the inbox/.test((await flowView(id)).triggers.find(one => one.kind === "email")?.status ?? ""), { timeoutMs: 30_000, everyMs: 1000 });
    // Priya writes in, and so does her out-of-office.
    await smtp.sendMail({ from: "Priya Shah <priya@example.com>", to: "support@shop.example", subject: "Refund for order 42?", messageId: "<m42@example.com>",
      text: "Hi,\n\nI was charged twice for order 42. Can you refund the second charge?\n\nThanks,\nPriya\n\nOn Tue, Support <support@shop.example> wrote:\n> Thanks for your order." });
    await smtp.sendMail({ from: "Priya Shah <priya@example.com>", to: "support@shop.example", subject: "Automatic reply: away", text: "Away until Monday.", headers: { "Auto-Submitted": "auto-replied" } });
    await checkNow();
    const card = await until("Priya's card", async () => (await flowView(id)).cards.find(one => one.title === "Refund for order 42?"), { timeoutMs: 60_000, everyMs: 2000 });
    if ((await flowView(id)).cards.some(one => /Automatic reply/.test(one.title))) throw new Error("the out-of-office became a card");
    if (!/^From: Priya Shah <priya@example.com>\n\nHi,/.test(card.description ?? "") || /Thanks for your order/.test(card.description ?? "")) throw new Error(`the card's details: ${card.description}`);
    // Claude drafts; the owner approves in the card's panel; the reply goes out.
    const drafted = await until("Claude's draft", async () => { const one = (await flowView(id)).cards.find(c => c.id === card.id); return one?.draft !== null && one?.draft !== undefined ? one : null; }, { timeoutMs: 300_000, everyMs: 3000 });
    await page.reload(); await page.waitForSelector("[data-zone]");
    await page.locator(`[data-card="${card.id}"]`).click();
    await page.click('[data-flow-card-panel] button:has-text("Approve")');
    await until("the card to be done", async () => (await flowView(id)).cards.find(one => one.id === card.id)?.state === "done", { timeoutMs: 120_000, everyMs: 2000 });
    // Read Priya's mailbox: the reply is there, in her thread.
    const got = await mail.inbox("priya@example.com");
    const reply = got.find(one => one.subject === "Re: Refund for order 42?");
    if (reply === undefined) throw new Error(`Priya's mailbox has: ${got.map(one => one.subject).join(", ")}`);
    if (!/In-Reply-To: <m42@example.com>/i.test(reply.headers)) throw new Error(`the reply isn't in her thread: ${reply.headers}`);
    const flat = text => text.replace(/\s+/g, " ").trim();
    if (!flat(reply.body).includes(flat(drafted.draft.text).slice(0, 60))) throw new Error(`the reply isn't the approved draft: ${flat(reply.body).slice(0, 120)} vs ${flat(drafted.draft.text).slice(0, 120)}`);
    await shot("email-inbox");
    return { draft: drafted.draft.text.slice(0, 160) };
  } finally {
    mail.stop();
  }
});

await journey("mail", SCRIPTED, "Follow-ups: a card emails someone and waits; their reply moves it on (a stranger's doesn't), one nobody answers gets a nudge in the same thread, and a stalled decision reminds its owner and moves on", ["Email inbox: a real email becomes a card, Claude drafts a reply, the owner approves it, and it arrives in the sender's thread"], async () => {
  const mail = await mailServer();
  try {
    // The mailbox is read for replies about once a minute (flow-replies.ts) and flows move every 15 s; this world runs
    // them FLOW_SPEEDUP times faster, so these four minutes are 20 s and a read comes every 5 s, keeping a reply that
    // lands just after a read safely inside the wait.
    const fast = w.flowSpeedup > 1;
    // On the real clock (--journeys all/real) the original three minutes and its bounds stand.
    const WAIT = fast ? 4 : 3;
    const at = (id, title, kind, x, y, rest) => ({ id, title, kind, zone: zone(x, y), ...none, next: null, onFail: null, ...rest });
    // A decision that stalls: after a minute its owner is reminded and it's anyone's to decide.
    const decisions = await newFlow("Decisions", [
      at("decide", "Owner decides", "approval", 0, 0, { toOwner: true, next: "done", limit: { minutes: 1, to: "anyone" } }),
      at("anyone", "Anyone decides", "approval", 360, 0, { next: "done" }),
      at("done", "Done", "done", 720, 0, {}),
    ], "decide");
    await addCard("Buy a second monitor", "For the design desk.");
    const id = await newFlow("Follow-ups", [
      at("ask", "Ask them", "email", 0, 0, { email: { to: "{{card.email}}", subject: "Question about {{card.title}}", body: "Hi, can we go ahead with {{card.title}}?" }, next: "wait", onFail: "stuck" }),
      at("wait", "Wait for an answer", "wait", 360, 0, { wait: { for: "reply", minutes: WAIT }, next: "answered", onFail: "nudge" }),
      at("answered", "They replied", "inbox", 720, 0, {}),
      at("nudge", "Nudge", "email", 360, 380, { email: { to: "{{card.email}}", subject: "Re: Question about {{card.title}}", body: "Just checking in about {{card.title}}." }, next: "gave-up", onFail: "stuck" }),
      at("gave-up", "Gave up", "done", 720, 380, {}),
      at("stuck", "Couldn't email", "inbox", 0, 380, {}),
    ], "ask");
    await addCard("order 42", "Priya <priya@example.com> asked about a refund.");
    await addCard("order 43", "Sam <sam@example.com> asked about a refund.");
    const cardOf = async title => (await flowView(id)).cards.find(one => one.title === title);
    await until("both emails out and both cards waiting", async () => (await cardOf("order 42"))?.stage === "wait" && (await cardOf("order 43"))?.stage === "wait", { timeoutMs: 120_000, everyMs: 2000 });
    // Each waiting card says until when, in the viewer's own time.
    await page.reload(); await page.waitForSelector("[data-zone]");
    const until42 = await page.locator("[data-card-deadline]").first().innerText();
    if (!until42.startsWith('No reply by ')) throw new Error(`the card says: ${until42}`);
    // The shown deadline is the one the engine acts on (scaled with the clock), not four real minutes away.
    const shownBy = Date.parse((await cardOf("order 43"))?.deadline?.at ?? "");
    if (!(shownBy - Date.now() <= Math.round(WAIT * 60_000 / w.flowSpeedup) + 5_000)) throw new Error(`the card's deadline is ${new Date(shownBy).toISOString()}, not within ${WAIT} flow-minutes`);
    await shot("follow-ups-waiting");
    const asked = await until("Priya's email", async () => (await mail.inbox("priya@example.com")).find(one => one.subject === "Question about order 42"), { timeoutMs: 60_000, everyMs: 2000 });
    const asked43 = await until("Sam's email", async () => (await mail.inbox("sam@example.com")).find(one => one.subject === "Question about order 43"), { timeoutMs: 60_000, everyMs: 2000 });
    // A reply must arrive just after a read: wait for a SUCCESSFUL read (a cursor, no failures) first, then send, and expect a LATER
    // successful read to take it. Only flow-replies.ts may take it: the Email inbox journey's trigger reads this mailbox too, so
    // its triggers are paused here and the journey says which path took the reply.
    sql("UPDATE flow_trigger SET state = 'paused' WHERE kind = 'email'");
    if (rows("SELECT id FROM flow_trigger WHERE kind = 'email' AND state = 'active'").length > 0) throw new Error("an email trigger is still active");
    const watched = () => rows("SELECT cursor, failures, last_outcome AS outcome, updated_at AS at FROM flow_mail_watch WHERE id = 1")[0] ?? null;
    const firstRead = await until("a successful mailbox read", async () => { const one = watched(); return one !== null && one.cursor !== null && one.failures === 0 && one.outcome !== null ? one : null; }, { timeoutMs: fast ? 60_000 : 150_000, everyMs: 1000 });
    // A stranger names Sam's email as if replying: it isn't Sam, so it isn't a reply.
    await mail.smtp.sendMail({ from: "Mallory <mallory@example.com>", to: "support@shop.example", subject: "Re: Question about order 43", inReplyTo: asked43.messageId, references: [asked43.messageId], text: "Yes, go ahead." });
    await mail.smtp.sendMail({ from: "Priya Shah <priya@example.com>", to: "support@shop.example", subject: "Re: Question about order 42", inReplyTo: asked.messageId, references: [asked.messageId],
      text: "Yes, please go ahead with order 42.\n\nOn Tue, Support <support@shop.example> wrote:\n> Hi, can we go ahead with order 42?" });
    const answered = await until("Priya's reply to move her card on", async () => { const one = await cardOf("order 42"); return one?.stage === "answered" ? one : null; }, { timeoutMs: fast ? 60_000 : 150_000, everyMs: fast ? 1000 : 3000 });
    // The mailbox watch (flow-replies.ts) read it: a later successful read that says it took one reply, not the inbox trigger.
    const laterRead = watched();
    if (laterRead === null || laterRead.failures !== 0 || !(laterRead.at > firstRead.at) || laterRead.cursor === firstRead.cursor || !(laterRead.outcome ?? "").startsWith("1 reply taken")) throw new Error(`the reply wasn't taken by a later successful mailbox read: first ${JSON.stringify(firstRead)}, later ${JSON.stringify(laterRead)}`);
    const kept = answered.outputs.find(one => one.stage === "wait")?.text ?? "";
    if (!/Yes, please go ahead with order 42/.test(kept) || /can we go ahead/.test(kept)) throw new Error(`the reply kept on the card: ${kept}`);
    if (!answered.comments.some(one => one.author === "priya@example.com")) throw new Error("the reply isn't in the card's discussion");
    // Nobody answers Sam: after the wait, a nudge goes out in the same thread and the card finishes.
    await page.reload(); await page.waitForSelector("[data-zone]");
    // Edit flow is in the flow's More menu.
    await page.locator("[data-flow-menu]:visible").first().click();
    await page.click('.k-menu button:has-text("Edit workflow")');
    await page.locator('[data-edit-step="wait"]').click();
    await page.waitForSelector('[data-flow-zone-panel="wait"]');
    await shot("wait-zone-settings");
    await page.click('button:has-text("Discard")');
    // The wait zone decides how long this takes (WAIT minutes, at FLOW_SPEEDUP times faster in a scripted world, then the nudge);
    // on the real clock the release's 90-second cap on scripted waits can't apply, and its own limit still bounds it.
    const gave = await until("Sam's card to finish without a reply", async () => { const one = await cardOf("order 43"); return one?.state === "done" ? one : null; }, { timeoutMs: fast ? 80_000 : (WAIT + 3) * 60_000, everyMs: fast ? 1000 : 5000, capped: fast });
    if (gave.comments.length > 0) throw new Error("the stranger's message was taken as Sam's reply");
    if (!gave.history.some(one => one.text.includes(`No reply after ${WAIT} minutes`))) throw new Error(`its history: ${gave.history.map(one => one.text).join(" | ")}`);
    const nudge = (await mail.inbox("sam@example.com")).find(one => one.subject === "Re: Question about order 43");
    if (nudge === undefined) throw new Error("the nudge didn't reach Sam");
    if (!nudge.headers.toLowerCase().includes(`in-reply-to: ${asked43.messageId}`.toLowerCase())) throw new Error(`the nudge isn't in the thread: ${nudge.headers}`);
    // The decision nobody made: its owner was reminded once, and it's anyone's to decide now.
    const stalled = (await flowView(decisions)).cards.find(one => one.title === "Buy a second monitor");
    if (stalled?.stage !== "anyone") throw new Error(`the stalled decision is in ${stalled?.stage}`);
    const reminded = rows(`SELECT subject FROM notification WHERE recipient = 'alex' AND subject LIKE '%has waited 1 minute in Owner decides%'`);
    if (reminded.length !== 1) throw new Error(`the owner got ${reminded.length} reminders`);
    // On a phone: the flow's cards, with what they wait on.
    const phone = await alexPhone("dark");
    await phone.goto(`${base}/flows/${id}`); await phone.waitForLoadState("load"); await settle(phone);
    await phone.screenshot({ path: join(w.out, "follow-ups-phone.png") });
    const wide = await phone.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    await putPhoneDown();
    if (wide) throw new Error("the flow scrolls sideways on a phone");
    return { reply: kept.slice(0, 120), nudge: nudge.subject, reminder: reminded[0].subject };
  } finally {
    mail.stop();
  }
});

/** Enable the real world's explicitly approved Codex backup through the same Settings form a person uses. */
async function enableSubagentBackup(id, capture = false) {
  if (w.scripted || w.agentProvider !== "codex") return;
  const open = async () => page.evaluate(() => { for (const detail of document.querySelectorAll("details")) detail.open = true; });
  await page.goto(`${base}/settings/lead/subagents/${id}`); await open();
  const form = page.locator(`form[action="/settings/lead/subagents/${id}/settings"]`);
  await form.locator('[name="codexBackupModel"]').fill(w.agentModel);
  if (capture) {
    await page.setViewportSize({ width: 390, height: 844 });
    await form.locator('[name="password"]').fill("wrong-synthetic-password");
    await Promise.all([page.waitForNavigation(), form.locator('button:has-text("Save settings")').click()]); await open();
    if (rows(`SELECT codex_backup_model FROM subagent WHERE id = ${id}`)[0].codex_backup_model !== null) throw new Error("A wrong password enabled the backup");
    if (await form.locator('[name="codexBackupModel"]').inputValue() !== w.agentModel) throw new Error("The refused settings lost the model draft");
    await form.scrollIntoViewIfNeeded(); await shot("codex-backup-phone-refused");
    if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)) throw new Error("Backup settings overflow on phone");
    await page.setViewportSize({ width: 1440, height: 900 });
  }
  await form.locator('[name="password"]').fill(w.passwords.alex);
  await Promise.all([page.waitForNavigation(), form.locator('button:has-text("Save settings")').click()]); await open();
  if (rows(`SELECT codex_backup_model FROM subagent WHERE id = ${id}`)[0].codex_backup_model !== w.agentModel) throw new Error("The exact backup model wasn't saved");
  if (capture) { await form.scrollIntoViewIfNeeded(); await shot("codex-backup-desktop"); await page.setViewportSize({ width: 390, height: 844 }); await form.scrollIntoViewIfNeeded(); await shot("codex-backup-phone"); await page.setViewportSize({ width: 1440, height: 900 }); }
}

// ------------------------------------------------------------------ two people on one flow

await journey("maya", SCRIPTED, "Subagents: Maya (a support rep) answers a question card, approves a small refund on its own, brings the big one to you, and stops while paused", [], async () => {
  // What Maya decides, card by card: questions answered, the $30 refund approved, the $400 one handed to you.
  const reads = /WHERE YOU ARE: the zone “Maya reads it”/, decides = /WHERE YOU ARE: the zone “Refund\?”/;
  script(
    { role: "subagent", when: [reads, /Title: Where is/], answer: { action: "route", answer: "Just a question", text: "Hi! Your order shipped and is on its way; it should reach you within 2 days. — Maya", reason: "A question about delivery, not a refund." } },
    { role: "subagent", when: [reads, /Title: (Charged twice|Broken TV)/], answer: { action: "route", answer: "Refund request", text: "Sorry about that! I've passed your refund request on, and you'll hear back today. — Maya", reason: "The customer asks for their money back." } },
    { role: "subagent", when: [decides, /Title: Charged twice/], answer: { action: "approve", reason: "A $30 duplicate charge is within my $50 limit." } },
    { role: "subagent", when: [decides, /Title: Broken TV/], answer: { action: "hand_off", note: "A $400 refund is over my $50 limit. I'd approve it: the screen arrived cracked.", reason: "Over my limit." } },
  );
  // A subagent from the Support rep template, on the Subagents page; its soul file saves as a new version.
  await watchHydration(page); await page.goto(`${base}/settings/lead/subagents`); await untilHydrated(page);
  await page.selectOption('form[data-new-subagent] select[name="template"]', "support");
  const subagentId = Number(await clickForId(page, "subagent", page.locator('form[data-new-subagent] button')));
  await untilHydrated(page);
  if (!subagentId) throw new Error(`no subagent page: ${page.url()}`);
  await enableSubagentBackup(subagentId, true);
  const soul = await page.inputValue("#subagent-soul");
  if (!/name: Maya/.test(soul) || !/Refunds and replacements up to \$50/.test(soul)) throw new Error(`the template's soul file: ${soul.slice(0, 200)}`);
  await page.fill("#subagent-soul", soul.replace("## What you know\n", "## What you know\n- Order numbers look like #1234.\n"));
  await Promise.all([page.waitForURL(url => url.pathname === `/settings/lead/subagents/${subagentId}` && /version 2/.test(url.searchParams.get("said") ?? "")), page.click('form[data-soul-form] button')]);
  if (!/version 2/.test(new URL(page.url()).searchParams.get("said") ?? "")) throw new Error(`saving the soul file said: ${page.url()}`);
  // A flow Maya works: she reads each message and picks where it goes, then decides the refunds.
  const at = (id, title, kind, x, y, rest) => ({ id, title, kind, zone: zone(x, y), ...none, next: null, onFail: null, ...rest });
  // Not "Support desk": the starter kit of that name is set up later in this world.
  const id = await newFlow("Customer help", [
    at("read", "Maya reads it", "subagent", 0, 0, { subagent: "maya", instructions: "Read the customer's message. Write the short reply we'd send them, and pick where it goes: a refund request goes to the refund decision; anything else is just a question.",
      routes: [{ answer: "Just a question", to: "answered" }, { answer: "Refund request", to: "decide" }], onFail: "stuck" }),
    at("decide", "Refund?", "approval", 360, 0, { subagent: "maya", toOwner: true, next: "refunded", onFail: "declined" }),
    at("answered", "Answered", "inbox", 0, 380, {}), at("refunded", "Refunded", "inbox", 720, 0, {}), at("declined", "Declined", "inbox", 720, 380, {}), at("stuck", "For a person", "inbox", 360, 380, {}),
  ], "read");
  await addCard("Where is my order #1201?", "Hi, I ordered a lamp last week and it hasn't arrived yet. Any news? — Priya");
  await addCard("Charged twice for order #1202", "I was charged $30 twice for the same order. Can I get the extra $30 back? — Sam");
  await addCard("Broken TV, order #1203", "My $400 TV arrived with a cracked screen. I want my money back. — Lee");
  const cardOf = async title => (await flowView(id)).cards.find(one => one.title.startsWith(title));
  const question = await until("Maya to answer the question card", async () => { const one = await cardOf("Where is my order"); return one?.stage === "answered" ? one : null; }, { timeoutMs: 420_000, everyMs: 3000 });
  const reply = question.outputs.find(one => one.stage === "read")?.text ?? "";
  if (reply.length < 20) throw new Error(`her reply: ${reply}`);
  // A scripted Maya approves the $30 refund on her own. A real one may instead bring it to you: "hand_off" is hers to use
  // whenever she isn't sure (a duplicate charge she can't check), so a real run takes either decision, but only hers:
  // her approval on its history, or the decision waiting on you with her note on it, which you then approve.
  let small = await until(w.scripted ? "Maya to approve the $30 refund on her own" : "Maya to decide the $30 refund (approve it, or bring it to you)", async () => {
    const one = await cardOf("Charged twice");
    return one?.stage === "refunded" || (!w.scripted && one?.canDecide && one?.handoff != null) ? one : null;
  }, { timeoutMs: 420_000, everyMs: 3000 });
  let smallHandedOff = null;
  if (small.stage !== "refunded") {
    smallHandedOff = small.handoff.note;
    await page.reload(); await page.waitForSelector("[data-zone]");
    await page.locator(`[data-card="${small.id}"]`).click();
    await page.waitForSelector(`[data-flow-card-panel="${small.id}"]`);
    if (!/^Maya · Support:/.test(await page.locator("[data-subagent-handoff]").innerText())) throw new Error("Maya's note isn't on the $30 decision");
    await page.click('[data-flow-card-panel] button:has-text("Approve")');
    small = await until("the $30 refund to be approved by you", async () => { const one = await cardOf("Charged twice"); return one?.stage === "refunded" ? one : null; }, { timeoutMs: 30_000, everyMs: 1000 });
  } else if (!small.history.some(one => /Approved by Maya \(AI\)/.test(one.text))) throw new Error(`its history: ${small.history.map(one => one.text).join(" | ")}`);
  const approvedByYou = () => rows(`SELECT COUNT(*) AS n FROM flow_event WHERE actor = 'alex' AND outcome = 'approved'`)[0]?.n ?? 0;
  const yoursBefore = approvedByYou();
  // The $400 one is over her limit: she brings it to the flow's owner (a decision, or a question first).
  const brought = await until("Maya to bring the $400 refund to you", async () => { const one = await cardOf("Broken TV"); return one?.canDecide || one?.question?.mine ? one : null; }, { timeoutMs: 420_000, everyMs: 3000 });
  await page.reload(); await page.waitForSelector("[data-zone]");
  await page.locator(`[data-card="${brought.id}"]`).click();
  await page.waitForSelector(`[data-flow-card-panel="${brought.id}"]`);
  await shot("subagent-brings-it");
  if (brought.question?.mine) {
    await page.locator(`[data-subagent-question] textarea`).fill("Yes, it's a refund request. Go ahead and send it to the refund decision.");
    await page.locator(`[data-subagent-question] button:has-text("Answer")`).click();
  }
  const handed = await until("the decision to be yours", async () => { const one = await cardOf("Broken TV"); return one?.canDecide ? one : one?.stage === "refunded" ? one : null; }, { timeoutMs: 420_000, everyMs: 3000 });
  if (handed.stage !== "refunded") {
    await page.reload(); await page.waitForSelector("[data-zone]");
    await page.locator(`[data-card="${handed.id}"]`).click();
    // What Maya said when she handed it over is in front of the person deciding.
    if (handed.handoff != null && !/^Maya · Support:/.test(await page.locator("[data-subagent-handoff]").innerText())) throw new Error("Maya's note isn't on the decision");
    await page.click('[data-flow-card-panel] button:has-text("Approve")');
    await until("the $400 refund to be approved by you", async () => (await cardOf("Broken TV"))?.stage === "refunded", { timeoutMs: 30_000, everyMs: 1000 });
  }
  const told = rows(`SELECT subject FROM notification WHERE recipient = 'alex' AND subject LIKE 'Maya · Support%'`);
  if (told.length === 0) throw new Error("you weren't told by Maya, under her name");
  if (approvedByYou() <= yoursBefore && rows(`SELECT 1 FROM subagent_question WHERE answered_by = 'alex'`).length === 0) throw new Error("no person decided the $400 refund");
  // Paused, the zones she handles wait; resumed, she picks the card up.
  await watchHydration(page); await page.goto(`${base}/settings/lead/subagents/${subagentId}`); await untilHydrated(page);
  await Promise.all([page.waitForNavigation(), page.click('button:has-text("Pause Maya")')]);
  await page.goto(`${base}/flows/${id}`); await page.waitForSelector("[data-zone]");
  await addCard("Where is order #1204?", "Just checking on my order. — Ana");
  await until("the card to wait while Maya is paused", async () => /paused/.test((await cardOf("Where is order #1204"))?.waiting ?? ""), { timeoutMs: 60_000, everyMs: 2000 });
  await watchHydration(page); await page.goto(`${base}/settings/lead/subagents/${subagentId}`); await untilHydrated(page);
  await Promise.all([page.waitForNavigation(), page.click('button:has-text("Resume Maya")')]);
  await until("Maya to pick it up again", async () => (await cardOf("Where is order #1204"))?.stage !== "read", { timeoutMs: 300_000, everyMs: 3000 });
  // Her page: what she did and why, and today's summary sent to her manager.
  await watchHydration(page); await page.goto(`${base}/settings/lead/subagents/${subagentId}`); await untilHydrated(page);
  await Promise.all([page.waitForNavigation(), page.click('button:has-text("Send today\'s summary")')]);
  if (rows(`SELECT 1 FROM notification WHERE kind = 'teammate-summary' AND recipient = 'alex'`).length === 0) throw new Error("no summary was sent");
  await shot("subagent-page");
  const phone = await alexPhone("dark");
  await phone.goto(`${base}/settings/lead/subagents/${subagentId}`); await phone.waitForLoadState("load"); await settle(phone);
  await phone.screenshot({ path: join(w.out, "subagent-phone.png") });
  const wide = await phone.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  await putPhoneDown();
  if (wide) throw new Error("the subagent page scrolls sideways on a phone");
  return { reply: reply.slice(0, 120), summary: (await page.locator(".subagent-summary").innerText()).slice(0, 200), ...(smallHandedOff === null ? {} : { smallHandedOff: smallHandedOff.slice(0, 200) }) };
});

await journey("maya", SCRIPTED, "The lead and its subagents in one place: Settings → Lead lists Maya with one Add subagent action on desktop and phone, an old teammate link lands on her page, and “ask Maya …” in chat is a card that, confirmed, puts one card on her desk and brings her answer back (D5)", ["Turn the lead chat on (first-run setup, with your password)", "Subagents: Maya (a support rep) answers a question card, approves a small refund on its own, brings the big one to you, and stops while paused"], async () => {
  const maya = rows("SELECT id FROM subagent WHERE handle = 'maya' AND state = 'active'")[0]?.id;
  if (!maya) throw new Error("Maya isn't on the team");
  // Settings → Lead: the lead and its subagents in one place (its Subagents section), with one action to add another.
  await page.goto(`${base}/settings/lead`);
  await page.waitForSelector("#subagents");
  const section = (await page.locator("#subagents").innerText()).replace(/\s+/g, " ");
  if (!/Maya · Support/.test(section)) throw new Error(`Settings → Lead's subagents: ${section}`);
  if (await page.locator("#subagents [data-add-subagent]").count() !== 1) throw new Error("Settings → Lead doesn't have exactly one Add subagent action");
  await page.locator("#subagents").scrollIntoViewIfNeeded();
  await shot("lead-subagents");
  const phone = await alexPhone("light");
  await phone.goto(`${base}/settings/lead`); await phone.waitForSelector("#subagents");
  await phone.locator("#subagents").scrollIntoViewIfNeeded(); await settle(phone);
  await phone.screenshot({ path: join(w.out, "lead-subagents-phone.png") });
  const wide = await phone.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  const add = await phone.locator("#subagents [data-add-subagent]").boundingBox();
  const row = await phone.locator("#subagents .k-slinks a").first().boundingBox();
  await putPhoneDown();
  if (wide) throw new Error("Settings → Lead scrolls sideways on a phone");
  if (add === null || add.height < 44 || row === null || row.height < 44) throw new Error(`tap targets on a phone: Add subagent ${add?.height}px, Maya's row ${row?.height}px`);
  // Add subagent opens the form on its page; a saved link to a teammate lands on the subagent's page.
  await page.click("#subagents [data-add-subagent]");
  await page.waitForSelector("details#add[open] form[data-new-subagent]");
  await page.goto(`${base}/teammates/${maya}`);
  if (new URL(page.url()).pathname !== `/settings/lead/subagents/${maya}`) throw new Error(`/teammates/${maya} led to ${page.url()}`);
  // "Ask Maya …": the lead drafts the ask as a card with exactly what goes to her; confirmed, one card lands on her desk
  // from you, she works it within her rules, and her answer comes back to you.
  script(
    { role: "lead", when: [/Ask Maya to look up order #1204/], answer: { steps: [
      // Subagent tools are found first (lead tools on demand), then called from the next step.
      { text: "", calls: [{ name: "find_tools", arguments: { query: "ask a subagent" } }] },
      { text: "Asking Maya.", calls: [{ name: "propose_subagent", arguments: { operation: "ask", subagent: maya, text: "Look up order #1204 and tell me when it ships." } }] },
      { text: "Maya will look it up once you confirm.", calls: [] },
    ] } },
    { role: "subagent", when: [/WHERE YOU ARE: the zone “Requests”/, /order #1204/], answer: { action: "route", answer: "Done", text: "Order #1204 ships tomorrow morning.", reason: "Looked it up." } },
  );
  const asked = await askLead("Ask Maya to look up order #1204 and tell me when it ships.");
  const pending = await pendingCard(asked.reply, "the card asking Maya", { label: "Ask Maya" });
  const shownAsk = (await pending.innerText()).replace(/\s+/g, " ");
  // A scripted lead's words are known; a real lead puts the ask in its own words, which must still carry the order.
  if (w.scripted ? !/Look up order #1204 and tell me when it ships\./.test(shownAsk) : !/1204/.test(shownAsk)) throw new Error(`the card asking Maya: ${shownAsk.slice(0, 300)}`);
  // The card's terms, one paragraph each: the first is exactly what goes to her.
  const shownTerms = (await pending.locator(".lc-card-body p, .so-card-body p").allInnerTexts()).map(one => one.replace(/\s+/g, " ").trim());
  // Her desk is made when the first card lands on it, so what was there before is counted across every flow.
  const deskBefore = rows("SELECT COALESCE(MAX(id), 0) AS id FROM flow_card")[0].id;
  await confirmCard(asked.reply, "Ask Maya");
  await shot("lead-asks-maya");
  // Confirmed, exactly one card lands on her desk, from you, and it is word for word what the card showed.
  const desk = rows(`SELECT desk_flow FROM subagent WHERE id = ${maya}`)[0]?.desk_flow;
  const cards = desk ? rows(`SELECT id, title, description, created_by FROM flow_card WHERE flow = ${desk} AND id > ${deskBefore}`) : [];
  if (cards.length !== 1 || cards[0].created_by !== "alex" || !/1204/.test(`${cards[0].title} ${cards[0].description ?? ""}`)) throw new Error(`Maya's desk has ${JSON.stringify(cards)}`);
  const sentAsk = String(cards[0].description ?? cards[0].title).replace(/\s+/g, " ").trim();
  if (sentAsk === "" || shownTerms[0] !== sentAsk) throw new Error(`the card showed ${JSON.stringify(shownTerms[0] ?? "").slice(0, 300)}, but Maya got ${JSON.stringify(sentAsk).slice(0, 300)}`);
  // Her answer to that card comes back to you. A real Maya with no order tool may ask you first: you tell her to say
  // what she can; or say she can't, which comes back to you the same way.
  const card = cards[0].id;
  let answeredHer = null;
  const answer = await until("Maya's answer to reach you", async () => {
    const reply = rows(`SELECT subject, body FROM notification WHERE kind = 'teammate-reply' AND recipient = 'alex' AND dedupe_key LIKE 'teammate-reply:${card}:%'`)[0];
    if (reply !== undefined) return reply;
    const question = w.scripted ? undefined : rows(`SELECT id, question FROM subagent_question WHERE card = ${card} AND asked_of = 'alex' AND state = 'open'`)[0];
    if (question !== undefined) {
      await page.goto(`${base}/settings/lead/subagents/${maya}`);
      const said = await post(`/settings/lead/subagents/questions/${question.id}/answer`, { text: "Tell me what you can from here, or that you can't look it up." });
      if (said.status >= 400) throw new Error(`answering her question: ${said.status} ${said.body.slice(0, 200)}`);
      answeredHer = question.question;
    }
    return null;
  }, { timeoutMs: w.scripted ? 120_000 : 420_000, everyMs: 1500 });
  if (w.scripted && !/#1204/.test(answer.body)) throw new Error(`her answer: ${answer.body}`);
  if (String(answer.body).trim() === "") throw new Error("her answer is empty");
  if (answeredHer !== null) answer.askedFirst = answeredHer.slice(0, 200);
  return { section: section.slice(0, 160), answer };
});

await journey("maya", SCRIPTED, "The lead queue: messages sent while the lead answers wait with Remove, can be moved Earlier, and join the same answer in the order shown", ["Turn the lead chat on (first-run setup, with your password)"], async () => {
  // The held step is the answer's only step until the journey releases it, so the lead cannot read a waiting message
  // before the person has had the chance to remove or reorder it; at release, the step ends and both join, in the order shown.
  const [hold] = script(
    { role: "lead", when: [/Summarise the refunds, slowly/], hold: true, answer: { steps: [{ text: "Refunds summarised.", calls: [] }, { text: "Overdue refunds and open questions covered, in the order you gave them.", calls: [] }] } },
    { role: "lead", when: [/Check which refunds are overdue/], answer: { steps: [{ text: "Overdue refunds checked.", calls: [] }] } },
    { role: "lead", when: [/Then list the open questions/], answer: { steps: [{ text: "Open questions listed.", calls: [] }] } },
  );
  await page.goto(`${base}/chat`);
  await page.waitForSelector("[data-workspace-composer] textarea");
  const messages = page.locator("[data-workspace-chat] [data-message-id]");
  // Send takes the message once the box is ready for it: while the previous message's delivery is still being
  // confirmed, Send is marked disabled and a press does nothing (as a person sees it). Then the box empties.
  const say = async text => {
    await page.fill("[data-workspace-composer] textarea", text);
    const send = page.locator('[data-workspace-composer] button[type="submit"].k-send:not(.k-stop):not([aria-disabled="true"])');
    await waitFor(send, `Send to take "${text}"`, { timeoutMs: 15_000 });
    await send.click();
    await until(`"${text}" to leave the box`, async () => (await page.inputValue("[data-workspace-composer] textarea")) === "", { timeoutMs: 15_000, everyMs: 200 });
  };
  // Every queue row made from here on is this journey's, whatever it says; what earlier journeys left isn't counted.
  const { id: before } = rows("SELECT COALESCE(MAX(id), 0) AS id FROM lead_message")[0];
  await say("Summarise the refunds, slowly.");
  await until("the first reply to be running", async () => rows("SELECT 1 FROM mate_turn WHERE state = 'running'").length === 1, { timeoutMs: 15_000 });
  const { id: firstTurn, thread } = rows("SELECT id, thread FROM mate_turn WHERE state = 'running' ORDER BY id DESC LIMIT 1")[0];
  // The composer stays usable while the lead answers; each message is saved and waits, with Remove.
  await say("Then list the open questions.");
  await waitFor(page.locator('[data-queue-state="queued"]').first(), "the second message shown waiting", { timeoutMs: 15_000 });
  await say("Check which refunds are overdue.");
  // A third message is taken back with Remove: it leaves the waiting list and never reaches the model.
  await say("Also email every customer a coupon.");
  const unwanted = messages.filter({ hasText: "Also email every customer a coupon." });
  await waitFor(unwanted.locator('[data-queue-state="queued"] .so-queued-remove'), "Remove on the third waiting message", { timeoutMs: 15_000 });
  await unwanted.locator('[data-queue-state="queued"] .so-queued-remove').click();
  await until("the removed message to leave the page", async () => (await unwanted.count()) === 0 || (await unwanted.locator('[data-queue-state="queued"]').count()) === 0, { timeoutMs: 15_000, everyMs: 200 });
  const waiting = messages.filter({ has: page.locator('[data-queue-state="queued"]') });
  await until("both messages shown waiting", async () => (await waiting.count()) === 2, { timeoutMs: 15_000, everyMs: 200 });
  if (await page.locator('[data-queue-state="queued"] .so-queued-remove').count() !== 2) throw new Error("a waiting message has no Remove, or the removed one still waits");
  const overdue = waiting.filter({ hasText: "Check which refunds are overdue." });
  const [edit] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === "/engine/chat/reorder" && r.request().method() === "POST"),
    overdue.getByRole("button", { name: "Earlier", exact: true }).click(),
  ]);
  if (!edit.ok() || !(await edit.json()).ok) throw new Error(`Queue move failed (HTTP ${edit.status()})`);
  await until("the moved message to come first", async () =>
    (await waiting.first().innerText()).includes("Check which refunds are overdue."));
  // Nothing joined before the step ended: both still wait, and the running turn is the first one alone.
  if (rows("SELECT 1 FROM lead_queue WHERE status = 'queued'").length !== 2) throw new Error("a waiting message joined before the person was done ordering");
  const busy = cli(["wait", "--for", `thread:lead:${thread}:idle`, "--timeout", "0", ...auth], { ok: [2] });
  if (busy.reason !== "timeout" || busy.state !== "running") throw new Error("A waiting message hid the active reply.");
  // A remote read token sees the same personal conversation and live reply as the browser.
  const made = await post("/settings/sessions", { action: "create-token", name: "queue-reader", access: "read", days: "30", password: w.passwords.alex });
  const token = made.body.match(/so_([a-f0-9]{12})_[A-Za-z0-9_-]{43}/);
  if (!token) throw new Error("Could not create a read token for the conversation.");
  try {
    const key = `thread:lead:${thread}`;
    const read = await remoteCli(token[0], ["read", key], 0);
    if (read.state !== "running" || !read.items.some(item => item.text === "Check which refunds are overdue.")) throw new Error("Remote read missed the queued message.");
    const wait = await remoteCli(token[0], ["wait", "--for", key + ":idle", "--timeout", "0"], 2);
    if (wait.state !== "running" || wait.reason !== "timeout") throw new Error("Remote wait missed the active reply.");
  } finally { await post("/settings/sessions", { action: "revoke-token", token: token[1], password: w.passwords.alex }); }
  const sentId = text => rows(`SELECT id FROM lead_message WHERE role = 'operator' AND text = '${text}' ORDER BY id DESC LIMIT 1`)[0].id;
  const [overdueId, questionsId] = [sentId("Check which refunds are overdue."), sentId("Then list the open questions.")];
  writeFileSync(join(w.provider.dir, "release-" + hold), "");
  await until("the answer to finish and save its reply", async () => {
    const row = rows(`SELECT state FROM mate_turn WHERE id = ${firstTurn}`)[0];
    return row?.state === "answered" && rows(`SELECT id FROM lead_message WHERE turn = ${firstTurn} AND role = 'assistant'`).length === 1;
  }, { timeoutMs: w.scripted ? 60_000 : 2 * REAL_TURN_MS, everyMs: 250 });
  // One turn answered all three messages: no second turn, both queue rows answered inside it.
  if (rows(`SELECT COUNT(*) AS n FROM mate_turn WHERE id > ${firstTurn}`)[0].n !== 0) throw new Error("a joined message was answered by a second turn");
  const joined = rows(`SELECT message, status, turn_id FROM lead_queue WHERE message > ${before} AND status <> 'cancelled' ORDER BY message`);
  if (joined.length !== 2 || joined.some(row => row.status !== "answered" || row.turn_id !== firstTurn)) throw new Error(`lead queue rows: ${JSON.stringify(joined)}`);
  if (rows(`SELECT 1 FROM lead_queue WHERE message > ${before} AND status = 'cancelled' AND turn_id IS NULL`).length !== 1) throw new Error("the removed message is not cancelled");
  const replyId = rows(`SELECT id FROM lead_message WHERE turn = ${firstTurn} AND role = 'assistant' ORDER BY id DESC LIMIT 1`)[0].id;
  await waitFor(page.locator(`[data-message-id="${replyId}"] [data-joined-message]`).nth(1), "both joined messages inside the reply", { timeoutMs: 15_000 });
  const shownOrder = await page.evaluate(id => [...document.querySelectorAll(`[data-message-id="${id}"] [data-joined-message]`)].map(one => Number(one.getAttribute("data-joined-message"))), replyId);
  if (JSON.stringify(shownOrder) !== JSON.stringify([overdueId, questionsId])) throw new Error(`joined in the wrong order: ${JSON.stringify({ shownOrder, overdueId, questionsId })}`);
  if (await page.locator('[data-queue-state="queued"]').count() !== 0) throw new Error("a joined message still shows as waiting");
  // What the model was sent: the joined follow-up carries both messages in the chosen order, and never the removed one.
  const sent = readdirSync(join(w.provider.dir, "prompts")).filter(name => name.endsWith("-lead.txt")).map(name => readFileSync(join(w.provider.dir, "prompts", name), "utf8"));
  if (sent.some(text => text.includes("Also email every customer a coupon."))) throw new Error("the removed message reached the model");
  const followUps = sent.filter(text => text.includes("Check which refunds are overdue.") || text.includes("Then list the open questions."));
  if (followUps.length === 0 || followUps.some(text => !(text.includes("Check which refunds are overdue.") && text.includes("Then list the open questions.") && text.indexOf("Check which refunds are overdue.") < text.indexOf("Then list the open questions."))))
    throw new Error(`the model was not sent the joined messages in the chosen order (${followUps.length} prompts carried them)`);
  if (!(await page.locator(`[data-message-id="${replyId}"]`).innerText()).includes("in the order you gave them")) throw new Error("the joined step did not answer the follow-ups");
  await shot("lead-queue-answered");
  return { shownOrder };
});

await journey("maya", SCRIPTED, "On a phone the chat box rides above the keyboard: the box and Send stay in view while typing, the newest message sits just above them, and the full screen comes back when the keyboard goes", ["The lead queue: messages sent while the lead answers wait with Remove, can be moved Earlier, and join the same answer in the order shown"], async () => {
  const phone = await alexPhone("light");
  await phone.goto(`${base}/chat`);
  const box = phone.locator("[data-workspace-composer] textarea");
  await waitFor(box, "the chat box");
  // A software keyboard as iOS Safari makes it: the page keeps its height and only the visible area shrinks (336px),
  // optionally panned down by Safari to show the field. No physical keyboard or Safari is claimed.
  const keyboard = (height, top) => phone.evaluate(([height, top]) => {
    if (height === 0) { delete visualViewport.height; delete visualViewport.offsetTop; }
    else { Object.defineProperty(visualViewport, "height", { configurable: true, get: () => innerHeight - height }); Object.defineProperty(visualViewport, "offsetTop", { configurable: true, get: () => top }); }
    visualViewport.dispatchEvent(new Event("resize"));
  }, [height, top]);
  const measure = () => phone.evaluate(() => {
    const form = document.activeElement.closest("form"), area = document.querySelector(".so-composer-area").getBoundingClientRect();
    const last = [...document.querySelectorAll("#chat-thread [data-message-id]")].at(-1)?.getBoundingClientRect();
    const shell = document.querySelector(".so-workspace").getBoundingClientRect();
    return { visible: visualViewport.offsetTop + visualViewport.height, box: document.activeElement.getBoundingClientRect().bottom, send: form.querySelector('button[type="submit"]').getBoundingClientRect().bottom,
      areaTop: area.top, lastBottom: last?.bottom ?? null, shellTop: shell.top, shellHeight: shell.height };
  });
  try {
    await box.focus();
    await box.fill("A first line\nand a second\nand a third");
    await keyboard(336, 0);
    await phone.waitForFunction(() => document.documentElement.hasAttribute("data-mobile-keyboard"));
    // The thread scrolls to its newest message after the resize; on a busy machine that lands later than 100 ms.
    await phone.waitForFunction(() => {
      const last = [...document.querySelectorAll("#chat-thread [data-message-id]")].at(-1)?.getBoundingClientRect();
      return last && last.bottom >= 0 && last.bottom <= document.querySelector(".so-composer-area").getBoundingClientRect().top + 1;
    }, null, { timeout: 5000 }).catch(() => {});
    const typing = await measure();
    await phone.screenshot({ path: join(w.out, "chat-keyboard-phone.png") });
    if (typing.box > typing.visible + 0.5 || typing.send > typing.visible + 0.5) throw new Error(`the chat box sits under the keyboard: ${JSON.stringify(typing)}`);
    if (typing.lastBottom === null || typing.lastBottom > typing.areaTop + 1 || typing.lastBottom < 0) throw new Error(`the newest message isn't just above the box: ${JSON.stringify(typing)}`);
    await keyboard(336, 120);
    await phone.waitForFunction(() => getComputedStyle(document.querySelector(".so-workspace")).top === "120px");
    const panned = await measure();
    if (Math.round(panned.shellTop) !== 120 || panned.box > panned.visible + 0.5) throw new Error(`the screen doesn't follow Safari's pan: ${JSON.stringify(panned)}`);
    if (await box.inputValue() !== "A first line\nand a second\nand a third") throw new Error("the draft changed while the keyboard moved");
    // The phone's keyboard has no Shift: its Return writes a new line, and nothing is sent.
    const sent = await phone.locator("#chat-thread [data-message-id]").count();
    await box.press("End"); await box.press("Enter");
    if (await box.inputValue() !== "A first line\nand a second\nand a third\n") throw new Error(`Return on the phone keyboard didn't write a new line: ${JSON.stringify(await box.inputValue())}`);
    if (await phone.locator("#chat-thread [data-message-id]").count() !== sent) throw new Error("Return on the phone keyboard sent the message");
    // A reader who scrolled up a little stays there when the box grows a line.
    const thread = phone.locator(".so-conversation > div").first(); // the hook's scroller, inside its root
    await thread.evaluate(node => { node.scrollTop = node.scrollHeight; });
    await phone.waitForTimeout(100);
    // A finger drag is a plain scroll (no wheel), as on a phone.
    await thread.evaluate(node => { node.scrollTop -= 40; });
    await phone.waitForTimeout(250);
    const before = await thread.evaluate(node => node.scrollTop);
    await box.fill("A first line\nand a second\nand a third\nand a fourth\nand a fifth");
    await phone.waitForTimeout(250);
    const after = await thread.evaluate(node => node.scrollTop);
    if (Math.abs(after - before) > 1) throw new Error(`a reader who scrolled up was moved from ${before} to ${after}`);
    // The keyboard closed while zoomed in, the box still focused: the screen comes back whole, not left at the keyboard's size.
    await phone.evaluate(() => Object.defineProperty(visualViewport, "scale", { configurable: true, get: () => 2 }));
    await keyboard(0, 0);
    await phone.waitForFunction(() => !document.documentElement.hasAttribute("data-mobile-keyboard"));
    await phone.waitForFunction(() => document.querySelector(".so-workspace").getBoundingClientRect().height === innerHeight, null, { timeout: 2000 }).catch(() => undefined);
    const zoomed = await phone.evaluate(() => document.querySelector(".so-workspace").getBoundingClientRect().height);
    await phone.evaluate(() => { delete visualViewport.scale; visualViewport.dispatchEvent(new Event("resize")); });
    await box.fill("");
    await box.blur();
    await phone.waitForTimeout(100);
    const rested = await phone.evaluate(() => document.querySelector(".so-workspace").getBoundingClientRect().height);
    if (Math.round(zoomed) !== 844 || Math.round(rested) !== 844) throw new Error(`the screen didn't come back to full height: zoomed ${zoomed}, after ${rested}`);
    return { typing, panned };
  } finally { await putPhoneDown(); }
});

await journey("maya", REAL_MODEL, "The lead adds a subagent and changes one's rules from plain words, as cards you confirm (real coding agent turns)", ["Turn the lead chat on (first-run setup, with your password)", "Subagents: Maya (a support rep) answers a question card, approves a small refund on its own, brings the big one to you, and stops while paused"], async () => {
  // The lead's own proposal is what's checked: the card it drafted (a reply without one fails quoting the reply and the
  // tools the lead called), then what confirming it saved.
  const confirm = async (asked, what, title) => {
    // A reply may contain more than one proposal; confirm the action whose exact terms this journey requested.
    const card = asked.reply.locator('[data-view="chat-card"][data-card-state="pending"]').filter({ hasText: title }).first();
    await card.waitFor({ timeout: 20_000 });
    await card.locator("[data-card-confirm]").click();
    await until(`${what} to be confirmed`, async () => (await asked.reply.locator('[data-view="chat-card"][data-card-state="confirmed"]').count()) > 0, { timeoutMs: 30_000 });
  };
  await confirm(await askLead("Add a sales rep subagent called Leo to this project. Just draft it, no need to ask."), "the card adding Leo", /Add Leo/);
  if (rows("SELECT 1 FROM subagent WHERE handle = 'leo' AND state = 'active'").length !== 1) throw new Error("Leo isn't on the team");
  await confirm(await askLead("Maya can approve refunds and replacements up to $100 on her own now. Update her rules."), "the card changing Maya's rules", /Update Maya/);
  const soul = rows("SELECT soul FROM subagent WHERE handle = 'maya'")[0]?.soul ?? "";
  if (!/\$100/.test(soul) || !/name: Maya/.test(soul)) throw new Error(`Maya's soul file: ${soul.slice(0, 400)}`);
  return { maya: soul.split("## Decide on your own")[1]?.split("##")[0]?.trim().slice(0, 200) };
});

/** Rosa's turns on one refund card, scripted: look the order up, refund it, then route it as refunded. */
function rosaRefunds(title, order, amount, zone = "Rosa handles it") {
  const on = [new RegExp(`WHERE YOU ARE: the zone “${zone}”`), new RegExp(`Title: ${title}`)];
  return [
    { role: "subagent", when: on, unless: [/\d\. store\.lookup_order/], answer: { action: "use_tool", tool: "store.lookup_order", input: { order }, reason: "To see what the customer paid." } },
    { role: "subagent", when: [...on, /\d\. store\.lookup_order/], unless: [/\d\. store\.refund_order/], answer: { action: "use_tool", tool: "store.refund_order", input: { order, amount }, reason: `The customer is owed $${amount}.` } },
    { role: "subagent", when: [...on, /\d\. store\.refund_order/], answer: { action: "route", answer: "Refunded", text: `Hi! I've refunded $${amount} on order ${order} to your original payment method; it takes up to 5 days to show. — Rosa`, reason: "The refund is made." } },
  ];
}

const TOOL_CHECK = "Subagents that act: Rosa uses a real store tool under her rules — looks orders up and refunds $30 on her own, asks you before $400, and your Approve makes exactly that call";
await journey(["rosa", "memory"], SCRIPTED, TOOL_CHECK, [], async () => {
  // What Rosa does with each card: looks the order up, refunds it with the store (the $400 one waits for you), says where it goes.
  script(rosaRefunds("Charged twice for order 2201", "2201", 30), rosaRefunds("Broken TV, order 2202", "2202", 400));
  // A real MCP server over stdio (named store: the lead never sees this project's folder name, shop): it looks orders up and refunds them, and writes down every call it gets.
  const shop = join(w.root, "shop-mcp.mjs"), log = join(w.root, "shop-calls.log");
  writeFileSync(shop, `import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
const orders = { "2201": "Order 2201: a desk lamp, $30. The card was charged twice: two $30 payments; one is a duplicate.", "2202": "Order 2202: a TV, $400. Delivered with a cracked screen; photo on file.",
  ...Object.fromEntries([120, 125, 130, 135, 140].map((amount, at) => [String(2204 + at), "Order " + (2204 + at) + ": a chair, $" + amount + ". Arrived broken; photo on file. The customer is owed a full refund."])) };
createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  if (message.method === "initialize") reply(message.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "store", version: "1" } });
  else if (message.method === "tools/list") reply(message.id, { tools: [
    { name: "lookup_order", description: "Look an order up by its number", inputSchema: { type: "object", properties: { order: { type: "string" } }, required: ["order"] }, annotations: { readOnlyHint: true } },
    { name: "refund_order", description: "Refund money on an order to the original payment method", inputSchema: { type: "object", properties: { order: { type: "string" }, amount: { type: "number", description: "dollars" } }, required: ["order", "amount"] } },
    { name: "delete_customer", description: "Delete a customer and their history", inputSchema: { type: "object", properties: { email: { type: "string" } }, required: ["email"] } },
    { name: "cancel_refund", description: "Cancel a refund that hasn't settled yet", inputSchema: { type: "object", properties: { order: { type: "string" }, amount: { type: "number" } }, required: ["order"] } },
  ] });
  else if (message.method === "tools/call") {
    appendFileSync(${JSON.stringify(log)}, JSON.stringify(message.params) + "\\n");
    const args = message.params.arguments ?? {};
    const order = String(args.order ?? "").replace(/^#/, "");
    reply(message.id, { content: [{ type: "text", text: message.params.name === "lookup_order" ? orders[order] ?? "No order " + order : message.params.name === "refund_order" ? "Refunded $" + args.amount + " on order " + order + " (refund R-" + order + ")."
      : message.params.name === "cancel_refund" ? "Cancelled the refund on order " + order + "." : "Deleted." }] });
  }
});
`);
  const calls = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  const refunds = order => calls().filter(one => one.name === "refund_order" && String(one.arguments?.order ?? "").replace(/^#/, "") === order);
  // The project tool, the way the Tools page adds one (with your password), and tested.
  await page.goto(`${base}/settings/tools?repo=${encodeURIComponent(repo)}`);
  for (const form of [{ action: "add-custom", name: "store", transport: "stdio", target: `${process.execPath} ${shop}`, password: w.passwords.alex }, { action: "test", name: "store" }]) {
    const answered = await page.request.post(`${base}/settings/tools/change`, { form: { csrf: await csrfOf(page), repo, shown: repo, ...form }, headers: await keyedHeaders(page, { origin: base }), maxRedirects: 0 });
    if (answered.status() >= 400) throw new Error(`the Tools page refused ${form.action}: ${answered.status()}`);
  }
  // Rosa, from the Support rep template; on her page she's let use the store.
  await page.goto(`${base}/settings/lead/subagents`);
  await page.evaluate(() => { for (const one of document.querySelectorAll("details")) one.open = true; });
  await page.selectOption('form[data-new-subagent] select[name="template"]', "support");
  await page.fill('form[data-new-subagent] input[name="name"]', "Rosa");
  const subagentId = Number(await clickForId(page, "subagent", page.locator('form[data-new-subagent] button')));
  await enableSubagentBackup(subagentId);
  await page.selectOption('form.tool-add select[name="tool"]', "store");
  await page.fill('form.tool-add input[name="password"]', w.passwords.alex);
  await Promise.all([page.waitForNavigation(), page.click('form.tool-add button')]);
  const shopRules = page.locator('[data-tool-grant="store"]');
  const ruleOf = action => shopRules.locator(`select[name="use.${action}"]`).inputValue();
  if (await ruleOf("lookup_order") !== "free" || await ruleOf("refund_order") !== "ask") throw new Error(`the starting rules: lookup ${await ruleOf("lookup_order")}, refund ${await ruleOf("refund_order")}`);
  // Refunds up to $50 on her own, and never deleting customers.
  await shopRules.locator('select[name="use.refund_order"]').selectOption("limit");
  await shopRules.locator('select[name="field.refund_order"]').selectOption("amount");
  await shopRules.locator('input[name="over.refund_order"]').fill("50");
  await shopRules.locator('select[name="use.delete_customer"]').selectOption("never");
  // Ask first → on her own up to $50 loosens a rule: it takes the password.
  await shopRules.locator('input[name="password"]').fill(w.passwords.alex);
  await Promise.all([page.waitForNavigation(), shopRules.locator('button:has-text("Save rules")').click()]);
  const rules = JSON.parse(rows(`SELECT rules_json FROM subagent_tool WHERE subagent = ${subagentId} AND tool = 'store'`)[0]?.rules_json ?? "{}");
  if (rules.refund_order?.limit?.over !== 50 || rules.delete_customer?.use !== "never") throw new Error(`the saved rules: ${JSON.stringify(rules)}`);
  await page.locator("#tools").scrollIntoViewIfNeeded(); await settle(page);
  await shot("subagent-tools");
  // A flow Rosa handles: she reads the refund request, uses the store, and says where it goes.
  const at = (id, title, kind, x, y, rest) => ({ id, title, kind, zone: zone(x, y), ...none, next: null, onFail: null, ...rest });
  const id = await newFlow("Refund desk", [
    at("rosa", "Rosa handles it", "subagent", 0, 0, { subagent: "rosa", instructions: "Look the order up in the store, then refund what the customer is owed with the store's refund. Write the short reply we'd send them.",
      routes: [{ answer: "Refunded", to: "refunded" }, { answer: "Nothing to refund", to: "answered" }], onFail: "stuck" }),
    at("refunded", "Refunded", "inbox", 360, 0, {}), at("answered", "Answered", "inbox", 360, 380, {}), at("stuck", "For a person", "inbox", 0, 380, {}),
  ], "rosa");
  await addCard("Charged twice for order 2201", "I was charged $30 twice for order 2201. Please refund the extra $30. — Sam");
  await addCard("Broken TV, order 2202", "My TV from order 2202 arrived with a cracked screen. Please refund the $400. — Lee");
  const cardOf = async title => (await flowView(id)).cards.find(one => one.title.startsWith(title));
  // $30: within her limit, so the store refunds it without asking anyone.
  const small = await until("Rosa to refund $30 on her own", async () => { const one = await cardOf("Charged twice"); return one !== undefined && one.stage !== "rosa" ? one : null; }, { timeoutMs: 420_000, everyMs: 3000 });
  if (small.stage !== "refunded" || refunds("2201").length !== 1 || Number(refunds("2201")[0].arguments.amount) !== 30) throw new Error(`the $30 card went to ${small.stage}; refund calls: ${JSON.stringify(refunds("2201"))}`);
  if (!small.calls.some(one => /refund_order/.test(one.words) && one.state === "done" && one.outcome === "Done")) throw new Error(`its receipts: ${JSON.stringify(small.calls)}`);
  // $400: over her limit. The call waits for you (she may ask a plain question first); nothing is refunded yet.
  const asking = await until("Rosa to ask you before refunding $400", async () => {
    const one = await cardOf("Broken TV");
    if (one?.question?.mine && one.question.call == null) {
      await post(`/settings/lead/subagents/questions/${one.question.id}/answer`, { text: "Yes, refund the full $400." });
      return null;
    }
    return one?.question?.mine && one.question.call != null ? one : one !== undefined && one.stage !== "rosa" ? one : null;
  }, { timeoutMs: 420_000, everyMs: 3000 });
  if (asking.question?.call == null) throw new Error(`the $400 card went to ${asking.stage} without asking: ${JSON.stringify(asking.calls)}`);
  if (refunds("2202").length !== 0) throw new Error("the $400 refund was made before anyone approved it");
  if (!/refund_order/.test(asking.question.question) || !/400/.test(asking.question.question)) throw new Error(`what you're asked: ${asking.question.question}`);
  if (rows(`SELECT 1 FROM notification WHERE recipient = 'alex' AND subject LIKE '%Rosa · Support asks to use refund_order%'`).length === 0) throw new Error("you weren't told in your chat app");
  await page.reload(); await page.waitForSelector("[data-zone]");
  await page.locator(`[data-card="${asking.id}"]`).click();
  await page.waitForSelector(`[data-subagent-question="${asking.question.id}"]`);
  await shot("subagent-asks-to-call");
  await page.locator(`[data-subagent-question="${asking.question.id}"] button:has-text("Approve")`).click();
  const approved = await until("the approved $400 refund to be made and Rosa to finish", async () => { const one = await cardOf("Broken TV"); return refunds("2202").length > 0 && one?.stage !== "rosa" ? one : null; }, { timeoutMs: 420_000, everyMs: 3000 });
  const made = refunds("2202");
  if (made.length !== 1 || Number(made[0].arguments.amount) !== 400) throw new Error(`the approved call: ${JSON.stringify(made)}`);
  if (!approved.calls.some(one => /refund_order/.test(one.words) && one.words.includes("amount 400") && one.outcome === "alex approved · done")) throw new Error(`its receipts: ${JSON.stringify(approved.calls)}`);
  if (calls().some(one => one.name === "delete_customer")) throw new Error("a never-allowed action was called");
  await page.reload(); await page.waitForSelector("[data-zone]");
  await page.locator(`[data-card="${approved.id}"]`).click();
  await page.waitForSelector("[data-subagent-calls]");
  await page.evaluate(() => { const one = document.querySelector("[data-subagent-calls]"); if (one) { one.open = true; one.scrollIntoView({ block: "center" }); } });
  await settle(page);
  await shot("subagent-receipts");
  // Her page lists the calls with what came of them; on a phone it fits.
  await page.goto(`${base}/settings/lead/subagents/${subagentId}`);
  await page.evaluate(() => { for (const one of document.querySelectorAll("details")) one.open = true; });
  if (!/Used store → refund_order/.test(await page.locator(".subagent-activity").innerText())) throw new Error("her page doesn't list her tool calls");
  const phone = await alexPhone("light");
  await phone.goto(`${base}/settings/lead/subagents/${subagentId}#tools`); await phone.waitForLoadState("load"); await settle(phone);
  await phone.screenshot({ path: join(w.out, "subagent-tools-phone.png") });
  const wide = await phone.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  await putPhoneDown();
  if (wide) throw new Error("the subagent page scrolls sideways on a phone");
  return { small: small.outputs.find(one => one.stage === "rosa")?.text?.slice(0, 120), big: approved.outputs.find(one => one.stage === "rosa")?.text?.slice(0, 120), calls: calls().map(one => `${one.name} ${JSON.stringify(one.arguments)}`) };
});

// In the rosa group's own world the lead chat isn't on yet: this journey turns it on the same way first.
await journey("rosa", REAL_MODEL, "The lead changes a subagent's tool rule from plain words, as a card you confirm (real coding agent turn)", [TOOL_CHECK], async () => {
  if (!leadChatOn) await turnLeadChatOn();
  // A chat card can only tighten a rule (letting her do more takes the password on her page), so the lead tightens one.
  const { reply } = await askLead("Rosa should ask me before any refund over $20 in the store from now on; under that she can still refund on her own. Just draft it.");
  const pending = reply.locator('[data-view="chat-card"][data-card-state="pending"]:has([data-card-confirm])');
  await waitFor(pending.first(), "a card changing Rosa's rule in the lead's reply", { seen: async () => `the reply “${(await reply.innerText()).replace(/\s+/g, " ").slice(0, 300)}”` });
  // The lead may draft her soul file's words too: confirm each card it drafted; the rule itself is what's checked.
  for (let left = 3; left > 0 && await pending.count() > 0; left--) {
    const before = await pending.count();
    await pending.first().locator("[data-card-confirm]").click();
    // Done with that card once it is no longer pending; one that never settles is left to the rule check below.
    await until("the confirmed card to settle", async () => (await pending.count()) < before, { timeoutMs: 10_000, everyMs: 250 }).catch(() => undefined);
  }
  const rules = await until("Rosa's refund rule to change", async () => {
    const saved = JSON.parse(rows("SELECT t.rules_json FROM subagent_tool t JOIN subagent m ON m.id = t.subagent WHERE m.handle = 'rosa' AND t.tool = 'store'")[0]?.rules_json ?? "{}");
    return saved.refund_order?.limit?.over === 20 ? saved : null;
  }, { timeoutMs: 30_000, everyMs: 1000 });
  if (rules.refund_order.use !== "free") throw new Error(`Rosa's refund rule: ${JSON.stringify(rules.refund_order)}`);
  return { rule: rules.refund_order };
});

await journey("memory", SCRIPTED, "Subagents remember and learn: Rosa keeps a customer's preference for later cards, you correct her memory, and after approving refunds in a row she suggests a looser rule you accept in one tap", [TOOL_CHECK], async () => {
  const mate = rows("SELECT id FROM subagent WHERE handle = 'rosa' AND state = 'active'")[0]?.id;
  const flowId = rows("SELECT id FROM flow WHERE name = 'Refund desk'")[0]?.id;
  if (!mate || !flowId) throw new Error("Rosa or her flow is missing");
  const cardOf = async title => (await flowView(flowId)).cards.find(one => one.title.startsWith(title));
  await page.goto(`${base}/flows/${flowId}`); await page.waitForSelector("[data-zone]");
  script({ role: "subagent", when: [/Title: Question from Priya Shah/], answer: { action: "route", answer: "Nothing to refund", text: "Hi Priya, order 2201 is all sorted: the duplicate $30 was refunded. I'll email you rather than call. — Rosa",
    reason: "A question; the refund was already made.", remember: "Priya Shah prefers store credit over refunds, and email over phone calls." } });
  for (const [at, amount] of [120, 125, 130, 135, 140].entries()) script(rosaRefunds(`Broken chair, order ${2204 + at}`, String(2204 + at), amount));
  // A customer says something worth keeping for later cards.
  await addCard("Question from Priya Shah", "Hi, it's Priya Shah. For anything in future: I always prefer store credit over a refund, and please email me rather than call. Is order 2201 all sorted now? — Priya");
  const kept = await until("Rosa to keep Priya's preference", async () => rows(`SELECT id, text FROM subagent_memory WHERE subagent = ${mate} AND source = 'subagent' AND state = 'active'`).find(one => /priya/i.test(one.text)) ?? null, { timeoutMs: 300_000, everyMs: 3000 });
  // On her page, the memory says where it came from; you correct it.
  await page.goto(`${base}/settings/lead/subagents/${mate}#memory`);
  const line = page.locator(`[data-memory="${kept.id}"]`);
  if (!/kept this from/.test(await line.innerText())) throw new Error(`the memory line: ${await line.innerText()}`);
  await line.locator("summary").click();
  await line.locator("textarea").fill("Priya Shah prefers store credit over refunds, and email over phone calls.");
  await Promise.all([page.waitForNavigation(), line.locator('button:has-text("Save")').click()]);
  if (rows(`SELECT text FROM subagent_memory WHERE id = ${kept.id}`)[0]?.text !== "Priya Shah prefers store credit over refunds, and email over phone calls.") throw new Error("the memory wasn't changed");
  await page.locator("#memory").scrollIntoViewIfNeeded(); await settle(page);
  await shot("subagent-memory");
  // Refunds over her limit, each approved: the approvals in a row teach her to suggest a looser rule.
  await page.goto(`${base}/flows/${flowId}`); await page.waitForSelector("[data-zone]");
  const amounts = [120, 125, 130, 135, 140];
  for (const [at, amount] of amounts.entries()) await addCard(`Broken chair, order ${2204 + at}`, `My chair from order ${2204 + at} arrived broken. Please refund the $${amount}. — Kim`);
  const suggestion = await until("Rosa to suggest a looser refund rule", async () => {
    for (const [at] of amounts.entries()) {
      const one = await cardOf(`Broken chair, order ${2204 + at}`);
      if (one?.question?.mine) await post(`/settings/lead/subagents/questions/${one.question.id}/answer`, one.question.call != null ? { choice: "approve" } : { text: "Yes, refund it in full." });
    }
    return rows(`SELECT id, said, rule_json FROM subagent_suggestion WHERE subagent = ${mate} AND state = 'open'`)[0] ?? null;
  }, { timeoutMs: 600_000, everyMs: 4000 });
  if (!/refund_order/.test(suggestion.said)) throw new Error(`the suggestion: ${suggestion.said}`);
  if (rows(`SELECT 1 FROM notification WHERE recipient = 'alex' AND subject LIKE '%Rosa · Support suggests a rule change%'`).length === 0) throw new Error("her manager wasn't told in their chat app");
  // One tap on her page accepts it: that one rule changes.
  await page.goto(`${base}/settings/lead/subagents/${mate}`);
  const offered = page.locator("[data-suggestion]");
  await offered.waitFor();
  await shot("subagent-suggests");
  const phone = await alexPhone("dark");
  await phone.goto(`${base}/settings/lead/subagents/${mate}`); await phone.waitForLoadState("load"); await settle(phone);
  await phone.screenshot({ path: join(w.out, "subagent-suggests-phone.png") });
  await phone.goto(`${base}/settings/lead/subagents/${mate}#memory`); await phone.waitForLoadState("load"); await settle(phone);
  await phone.screenshot({ path: join(w.out, "subagent-memory-phone.png") });
  const wide = await phone.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  await putPhoneDown();
  if (wide) throw new Error("the subagent page scrolls sideways on a phone");
  // Accepting a looser rule she suggested takes the password, on her page (a chat tap can't).
  // (A password remembered on this computer stands in for it: then the field isn't drawn, and the server still checks.)
  const typed = offered.locator('input[name="password"]');
  if (await typed.isVisible()) await typed.fill(w.passwords.alex);
  else if (await page.locator("form[data-fresh-chip]").count() === 0) throw new Error("accepting the looser rule asks for no password, and none is remembered");
  await Promise.all([page.waitForNavigation(), offered.locator('button:has-text("Yes, change it")').click()]);
  const rule = JSON.parse(rows(`SELECT rules_json FROM subagent_tool WHERE subagent = ${mate} AND tool = 'store'`)[0]?.rules_json ?? "{}").refund_order;
  if (JSON.stringify(rule) !== suggestion.rule_json) throw new Error(`her refund rule is ${JSON.stringify(rule)}, not the suggested ${suggestion.rule_json}`);
  // Let the rest of the refunds finish so nothing is left waiting.
  await until("the chair refunds to finish", async () => {
    let left = 0;
    for (const [at] of amounts.entries()) {
      const one = await cardOf(`Broken chair, order ${2204 + at}`);
      if (one?.question?.mine) await post(`/settings/lead/subagents/questions/${one.question.id}/answer`, one.question.call != null ? { choice: "approve" } : { text: "Yes, refund it in full." });
      if (one?.stage === "rosa") left++;
    }
    return left === 0;
  }, { timeoutMs: 600_000, everyMs: 4000 });
  return { memory: kept.text, suggestion: suggestion.said, rule };
});

await journey("rosa", SCRIPTED, "A subagent's routine: added on its page for weekdays, run now, it looks the order up with its tool and its answer reaches its manager", [TOOL_CHECK], async () => {
  const mate = rows("SELECT id FROM subagent WHERE handle = 'rosa' AND state = 'active'")[0]?.id;
  if (!mate) throw new Error("Rosa is missing");
  await page.goto(`${base}/settings/lead/subagents/${mate}#desk`);
  const form = page.locator("form.routine-add");
  await form.locator('input[name="schedule"]').fill("weekdays 09:00");
  const request = [/WHERE YOU ARE: the zone “Requests”/, /Title: Look up order 2201/];
  script(
    { role: "subagent", when: request, unless: [/\d\. store\.lookup_order/], answer: { action: "use_tool", tool: "store.lookup_order", input: { order: "2201" }, reason: "The routine asks for its status." } },
    { role: "subagent", when: [...request, /\d\. store\.lookup_order/], answer: { action: "route", answer: "Done", text: "Order 2201, a $30 desk lamp, was charged twice: one $30 payment is a duplicate, and it has been refunded.", reason: "Answered from the store." } },
  );
  await form.locator('input[name="text"]').fill("Look up order 2201 in the store and tell me its status in one sentence.");
  await Promise.all([page.waitForNavigation(), form.locator("button").click()]);
  const routine = page.locator("[data-routine]").first();
  if (!/weekdays at 09:00/.test(await routine.innerText())) throw new Error(`the routine reads: ${await routine.innerText()}`);
  const desk = rows(`SELECT desk_flow FROM subagent WHERE id = ${mate}`)[0]?.desk_flow;
  if (!desk) throw new Error("Rosa has no desk");
  await Promise.all([page.waitForNavigation(), routine.locator('button:has-text("Run now")').click()]);
  const answer = await until("Rosa's answer to reach her manager", async () => rows("SELECT subject, body FROM notification WHERE kind = 'teammate-reply' AND recipient = 'alex' AND subject LIKE 'Rosa · %'")[0] ?? null, { timeoutMs: 300_000, everyMs: 3000 });
  if (!answer.subject.startsWith('Rosa · Support: Look up order 2201') || !/2201|lamp|refund/i.test(answer.body)) throw new Error(`the answer: ${answer.subject} — ${answer.body}`);
  const card = (await flowView(desk)).cards[0];
  if (card?.stage !== "done") throw new Error(`the routine's card is in ${card?.stage}`);
  await page.goto(`${base}/settings/lead/subagents/${mate}#desk`); await page.waitForLoadState("load");
  await page.locator("#desk").scrollIntoViewIfNeeded();
  await shot("subagent-desk");
  const phone = await alexPhone("light");
  await phone.goto(`${base}/settings/lead/subagents/${mate}#desk`); await phone.waitForLoadState("load"); await settle(phone);
  await phone.screenshot({ path: join(w.out, "subagent-desk-phone.png") });
  const wide = await phone.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  await putPhoneDown();
  if (wide) throw new Error("the subagent page scrolls sideways on a phone");
  return { answer: answer.body.slice(0, 160) };
});

await journey("rosa", SCRIPTED, "A subagent's week and undo: its page shows the week with what its turns cost and what you overrode; name an undo for refunds, undo Rosa's $30 refund from its card, and send the week's report", [TOOL_CHECK], async () => {
  const mate = rows("SELECT id FROM subagent WHERE handle = 'rosa' AND state = 'active'")[0]?.id;
  const flowId = rows("SELECT id FROM flow WHERE name = 'Refund desk'")[0]?.id;
  if (!mate || !flowId) throw new Error("Rosa or her flow is missing");
  if (rows(`SELECT COUNT(*) AS n FROM subagent_turn WHERE subagent = ${mate} AND cost_usd IS NOT NULL`)[0]?.n < 1) throw new Error("no turn kept what it cost");
  // Under Tools → Undo: cancel_refund undoes refund_order.
  await page.goto(`${base}/settings/lead/subagents/${mate}#tools`);
  const store = page.locator('[data-tool-grant="store"]');
  await store.locator("details.tool-undo summary").click();
  await store.locator('select[name="undo.refund_order"]').selectOption("cancel_refund");
  await Promise.all([page.waitForNavigation(), store.locator('button:has-text("Save rules")').click()]);
  if (JSON.parse(rows(`SELECT rules_json FROM subagent_tool WHERE subagent = ${mate} AND tool = 'store'`)[0]?.rules_json ?? "{}").refund_order?.undo !== "cancel_refund") throw new Error("the undo wasn't saved");
  // On the $30 card's receipts: Undo with cancel_refund, made as you with the same input.
  const cardId = (await flowView(flowId)).cards.find(one => one.title.startsWith("Charged twice"))?.id;
  await page.goto(`${base}/flows/${flowId}?card=${cardId}`); await page.waitForSelector(`[data-flow-card-panel="${cardId}"]`);
  await page.evaluate(() => { const one = document.querySelector("[data-subagent-calls]"); if (one) one.open = true; });
  await page.locator("[data-subagent-undo]").first().click();
  const log = join(w.root, "shop-calls.log");
  await until("the refund to be cancelled", async () => readFileSync(log, "utf8").includes('"cancel_refund"'), { timeoutMs: 30_000, everyMs: 500 });
  const cancelled = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)).find(one => one.name === "cancel_refund");
  if (String(cancelled.arguments.order).replace(/^#/, "") !== "2201" || Number(cancelled.arguments.amount) !== 30) throw new Error(`the undo call: ${JSON.stringify(cancelled)}`);
  if (rows("SELECT undone_by FROM subagent_call WHERE action = 'refund_order' AND undone_by IS NOT NULL").length !== 1) throw new Error("the refund isn't marked undone");
  await page.reload(); await page.waitForSelector(`[data-flow-card-panel="${cardId}"]`);
  await page.evaluate(() => { const one = document.querySelector("[data-subagent-calls]"); if (one) { one.open = true; one.scrollIntoView({ block: "center" }); } });
  await settle(page);
  await shot("subagent-undone");
  // Its page: the week, and the report sent now.
  await page.goto(`${base}/settings/lead/subagents/${mate}#week`);
  const week = await page.locator("#week").innerText();
  if (!/Tool calls: \d+ made/.test(week) || !/at API prices/.test(week) || !/undone/.test(week)) throw new Error(`the week reads: ${week.slice(0, 400)}`);
  await Promise.all([page.waitForNavigation(), page.click('#week button:has-text("Send the week\'s report")')]);
  const report = rows("SELECT subject, body FROM notification WHERE kind = 'teammate-weekly' AND recipient = 'alex'")[0];
  if (report?.subject !== "Rosa · Support: the week") throw new Error(`the report: ${JSON.stringify(report)}`);
  await page.locator("#week").scrollIntoViewIfNeeded(); await settle(page);
  await shot("subagent-week");
  return { report: report.body.slice(0, 300) };
});

await journey("flows", SCRIPTED, "Starter kits: the Support desk kit sets up Maya and its flow in one click, its checklist says what's left, and Try it has Maya draft a reply for you to check", [], async () => {
  script({ role: "subagent", when: [/WHERE YOU ARE: the zone “Maya answers”/, /Title: Where's my order/], answer: { action: "route", answer: "Reply", text: "Hi Priya, good news: order #1042 shipped on the 15th with UPS and is out for delivery tomorrow. Thanks for your patience! — Maya", reason: "The order's status is in the message." } });
  await page.goto(`${base}/flows/new?group=kits`);
  await page.waitForSelector('[data-kit="support-desk"]');
  if ((await page.locator("[data-kit]").count()) !== 4) throw new Error("the gallery doesn't show the four kits");
  await shot("kits-gallery");
  const phone = await alexPhone("dark");
  await phone.goto(`${base}/flows/new?group=kits`); await phone.waitForSelector("[data-kit]"); await settle(phone);
  await phone.screenshot({ path: join(w.out, "kits-gallery-phone.png") });
  const wide = await phone.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  await putPhoneDown();
  if (wide) throw new Error("the kits gallery scrolls sideways on a phone");
  // Set it up opens the kit's page; one press there sets it up, and the page becomes the checklist.
  await Promise.all([page.waitForURL(url => url.pathname === "/kits/support-desk"), page.locator('[data-kit="support-desk"] a:has-text("Set it up")').click()]);
  if (!/\/kits\/support-desk/.test(page.url())) throw new Error(`Set it up went to ${page.url()}`);
  await Promise.all([page.waitForURL(url => url.pathname === "/kits/support-desk" && url.searchParams.has("said")), page.locator('#fl-kit-setup button[type="submit"]').click()]);
  if (!/\/kits\/support-desk/.test(page.url())) throw new Error(`setting it up went to ${page.url()}`);
  const done = async id => (await page.locator(`[data-step="${id}"]`).getAttribute("data-done")) === "true";
  if (!(await done("subagent")) || !(await done("flow")) || await done("sample")) throw new Error("the checklist doesn't read subagent and flow done, sample to try");
  if ((await page.locator('[data-step="tool-stripe"] a:has-text("Connect")').count()) !== 1) throw new Error("the checklist doesn't offer to connect Stripe");
  await shot("kit-checklist");
  const flow = rows("SELECT id FROM flow WHERE name = 'Support desk' AND state = 'active'")[0]?.id;
  if (!flow || rows("SELECT 1 FROM subagent WHERE handle = 'maya' AND state = 'active'").length !== 1) throw new Error("the kit didn't make Maya and the Support desk flow");
  // Try it: a sample customer email, and Maya drafts the reply you check.
  await Promise.all([page.waitForURL(url => url.pathname === `/flows/${flow}`), page.locator('[data-step="sample"] button:has-text("Try it")').click()]);
  if (!new RegExp(`/flows/${flow}`).test(page.url())) throw new Error(`Try it went to ${page.url()}`);
  const worked = await until("Maya to draft a reply to the sample", async () => {
    const card = (await flowView(flow)).cards.find(one => one.title.startsWith("Where's my order"));
    return card !== undefined && card.stage !== "answer" ? card : null;
  }, { timeoutMs: 300_000, everyMs: 3000 });
  const draft = worked.outputs.find(one => one.stage === "answer")?.text ?? "";
  if (draft.length < 20) throw new Error(`Maya's draft: ${draft}`);
  // The sample carries the order's status, so Maya can answer it without a tool connected.
  if (worked.stage !== "check") throw new Error(`Maya sent the sample to "${worked.stage}" instead of a reply to check: ${draft.slice(0, 200)}`);
  if (worked.draft?.text !== draft || !worked.canDecide) throw new Error("the reply isn't in front of you to check");
  await page.goto(`${base}/flows/${flow}`); await page.waitForSelector("[data-zone]");
  await shot("kit-flow");
  await page.locator(`[data-card="${worked.id}"]`).click();
  await page.waitForSelector("[data-flow-draft-edit]");
  await shot("kit-sample-draft");
  await page.goto(`${base}/kits/support-desk?repo=${encodeURIComponent(repo)}`);
  if (!(await done("sample"))) throw new Error("the checklist doesn't mark the sample tried");
  return { stage: worked.stage, draft: draft.slice(0, 160) };
});

await journey("flows", SCRIPTED, "One-click connections: Connect Stripe on the kit's checklist, allow it on Stripe's page, and Maya can use it; the sign-in stays out of the database and the worker renews it", ["Starter kits: the Support desk kit sets up Maya and its flow in one click, its checklist says what's left, and Try it has Maya draft a reply for you to check"], async () => {
  // Toolroll's own secrets folder beside its database (as files: the kit keeps every run out of the login keychain).
  const secrets = join(dirname(w.db), "tool-secrets", createHash("sha256").update(repo).digest("hex").slice(0, 16), "stripe.json");
  try {
    await watchHydration(page); await page.goto(`${base}/kits/support-desk?repo=${encodeURIComponent(repo)}`); await untilHydrated(page);
    await Promise.all([page.waitForURL(url => url.pathname === "/settings/tools" && url.searchParams.get("connect") === "stripe" && url.hash === "#connect"), page.locator('[data-step="tool-stripe"] a:has-text("Connect")').click()]);
    if (!/\/settings\/tools\?.*kit=support-desk&connect=stripe#connect$/.test(page.url())) throw new Error(`Connect went to ${page.url()}`);
    if ((await page.locator('#connect-stripe[data-state="open"]').count()) !== 1 || (await page.locator("#connect .k-srec").count()) < 15) throw new Error("the one-click services aren't offered");
    // The service the link asked for comes first, and its Connect is the page's one primary, confirming for this project.
    const wanted = page.locator("#connect .k-srec").first();
    if (!(await page.locator("#connect").isVisible()) || (await wanted.getAttribute("id")) !== "connect-stripe"
      || (await page.locator("#connect-stripe-form").getAttribute("data-k-confirm")) !== `Connect Stripe to ${basename(repo)}`
      || !(await page.locator("#connect-stripe-form [data-k-save]").evaluate(el => el.classList.contains("k-btn-primary")))) throw new Error("the page doesn't open on Connect and a Connect Stripe button naming the project");
    if ((await page.locator('select[name="catalog"] option[value="sentry"]').count()) !== 0) throw new Error("Sentry is still offered with a key as well as by signing in");
    await shot("connect-tiles");
    const phone = await alexPhone("light");
    await phone.goto(`${base}/settings/tools?repo=${encodeURIComponent(repo)}&kit=support-desk&connect=stripe#connect`); await phone.waitForSelector("#connect-stripe"); await settle(phone);
    await phone.screenshot({ path: join(w.out, "connect-tiles-phone.png") });
    const wide = await phone.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    await putPhoneDown();
    if (wide) throw new Error("the connect tiles scroll sideways on a phone");
    // One click (with the password every new tool takes), then Stripe's own page.
    await page.click("#connect-stripe-form [data-k-save]");
    const asked = page.locator("#connect-stripe-form-pop");
    if (await asked.waitFor({ state: "visible", timeout: 3_000 }).then(() => true, () => false)) {
      await asked.locator('input[type="password"]').fill(w.passwords.alex);
      await asked.locator("[data-k-sconfirm]").click();
    }
    await page.waitForURL(url => url.port === String(stand.port) && url.pathname === "/authorize", { timeout: 30_000 });
    if (stand.registered.at(-1)?.redirect_uris?.[0] !== `${base}/settings/tools/connected`) throw new Error(`registered with ${JSON.stringify(stand.registered.at(-1))}`);
    // Someone else finishing this sign-in (the link sent to them) lands nowhere: the return must come to this browser.
    const elsewhere = await (await fetch(`${base}/settings/tools/connected?state=${new URL(page.url()).searchParams.get("state")}&code=someone-elses`)).text();
    if (!/started in another browser/.test(elsewhere)) throw new Error(`a return from another browser: ${elsewhere.slice(0, 200)}`);
    await Promise.all([page.waitForURL(/\/kits\/support-desk/, { timeout: 30_000 }), page.click('button:has-text("Allow")')]);
    const said = await page.locator('.k-notice.info, [role="status"]').first().innerText();
    if (!new RegExp(`Stripe is connected to ${basename(repo)}, and Maya can use it`).test(said)) throw new Error(`back on the kit: ${said}`);
    if ((await page.locator('[data-step="tool-stripe"]').getAttribute("data-done")) !== "true") throw new Error("the checklist doesn't say Maya can use Stripe");
    await shot("kit-connected");
    const tool = rows("SELECT spec_json FROM project_tool WHERE name = 'stripe'")[0];
    if (!tool || JSON.parse(tool.spec_json).url !== `${standBase}/mcp`) throw new Error(`the tool: ${JSON.stringify(tool)}`);
    if (rows("SELECT 1 FROM subagent_tool t JOIN subagent m ON m.id = t.subagent WHERE m.handle = 'maya' AND t.tool = 'stripe'").length !== 1) throw new Error("Maya wasn't given Stripe");
    const first = JSON.parse(readFileSync(secrets, "utf8"));
    if (!stand.live.has(first.OAUTH_ACCESS_TOKEN) || !first.OAUTH_REFRESH_TOKEN) throw new Error("the sign-in isn't in the tool's secrets file");
    for (const file of [w.db, `${w.db}-wal`].filter(existsSync)) if (readFileSync(file).includes(first.OAUTH_REFRESH_TOKEN)) throw new Error(`the sign-in reached ${file}`);
    // Two minutes left on it: the worker renews it, and the tool works with the new one.
    await until("the worker to renew the sign-in", async () => stand.grants.some(one => one.grant_type === "refresh_token" && one.refresh_token === first.OAUTH_REFRESH_TOKEN) ? true : null, { timeoutMs: 90_000, everyMs: 1000 });
    // The provider answers before the worker saves what it got: wait for the save, not just the exchange.
    await until("the renewed sign-in to be kept", async () => JSON.parse(readFileSync(secrets, "utf8")).OAUTH_ACCESS_TOKEN !== first.OAUTH_ACCESS_TOKEN ? true : null, { timeoutMs: 30_000, everyMs: 500 })
      .catch(() => { throw new Error("the renewed sign-in wasn't kept"); });
    stand.live.delete(first.OAUTH_ACCESS_TOKEN);
    await watchHydration(page); await page.goto(`${base}/settings/tools?repo=${encodeURIComponent(repo)}`); await untilHydrated(page);
    await Promise.all([page.waitForNavigation(), page.locator('#tool-stripe button:has-text("Test")').click()]);
    const tested = await page.locator('.k-notice.info, [role="status"]').first().innerText();
    if (!/stripe works: 2 tools/.test(tested)) throw new Error(`the test after renewal: ${JSON.stringify(tested)}; the page at ${page.url()} says ${JSON.stringify(await page.locator('.k-notice, [role="status"], [role="alert"]').allInnerTexts())}`);
    return { grants: stand.grants.map(one => one.grant_type) };
  } finally {
    rmSync(secrets, { force: true });
  }
});

await journey("pages", SCRIPTED, "Sign-in with an identity provider: turned on in Settings, a person signs in there and gets an account from their groups, their approvals are that sign-in (no password), and a group that may not enter is refused", [], async () => {
  await page.goto(`${base}/settings/sign-in`);
  if (!(await page.locator("#provider code.k-scode").first().innerText()).endsWith("/login/sso/callback")) throw new Error("the page doesn't say which address to register");
  const ssoForm = page.locator("#sign-in-form");
  await ssoForm.locator('input[name="issuer"]').fill(idpBase); await ssoForm.locator('input[name="client-id"]').fill("so-e2e"); await ssoForm.locator('input[name="client-secret"]').fill(`idp-${randomBytes(6).toString("hex")}`);
  await ssoForm.locator("details.k-disclose:has(input[name=\"label\"]) > summary").click(); await ssoForm.locator('input[name="label"]').fill("Acme SSO");
  await ssoForm.locator('input[name="group-0"]').fill("eng-leads"); await ssoForm.locator('select[name="role-0"]').selectOption("operator"); await ssoForm.locator('input[name="projects-0"][value="all"]').check();
  await kitSave(page, ssoForm, { password: w.passwords.alex });
  const said = await page.locator(".k-notice", { hasText: "People can sign in" }).first().innerText({ timeout: 10_000 }).catch(() => page.locator("main").innerText());
  if (!/People can sign in with Acme SSO/.test(said)) throw new Error(`turning it on: ${said.slice(0, 300)}`);
  await shot("sign-in-settings");
  const context = await w.browser.newContext();
  try {
    const priya = await context.newPage();
    await priya.goto(`${base}/login`);
    await settle(priya); await priya.screenshot({ path: join(w.out, "sign-in-with-provider.png") });
    await Promise.all([priya.waitForURL(/127\.0\.0\.1:\d+\/authorize/), priya.click('a[href^="/login/sso"]:has-text("Sign in with Acme SSO")')]);
    await Promise.all([priya.waitForURL(url => url.port === new URL(base).port && !url.pathname.startsWith("/login"), { timeout: 30_000 }), priya.click('a:has-text("Sign in as priya")')]);
    await priya.waitForSelector("[data-workspace-shell]");
    if (rows("SELECT role FROM approver WHERE name = 'priya'")[0]?.role !== "approver") throw new Error("priya didn't get an operator account from the eng-leads group");
    // A step-up is that sign-in: no password field. The sign-in itself never counts as checked now (B2); one explicit
    // re-check with the provider does, for the next step-up, and adding a tool goes through.
    // The popover is the page's own script: wait until the page has hydrated (it says so) before pressing Save.
    await priya.addInitScript(() => { addEventListener("standing-orders:workspace-rendered", () => { globalThis.__soRendered = true; }); });
    await priya.goto(`${base}/settings/tools?repo=${encodeURIComponent(repo)}`);
    await priya.waitForFunction(() => globalThis.__soRendered === true, null, { timeout: 30_000 });
    // Add on the common tools: the confirmation popover offers the provider's check, never a password field.
    const catalog = priya.locator("#tools-add-catalog");
    await catalog.locator('select[name="catalog"]').selectOption("chrome-devtools");
    await catalog.locator("[data-k-save]").click();
    const pop = priya.locator("#tools-add-catalog-pop");
    await pop.waitFor({ timeout: 10_000 });
    const recheck = pop.locator('[data-sso-step-up="confirm"]');
    if ((await recheck.count()) !== 1 || (await pop.locator('input[type="password"]').count()) !== 0) throw new Error("the step-up doesn't offer priya the provider's check");
    await Promise.all([priya.waitForURL(/127\.0\.0\.1:\d+\/authorize/), recheck.click()]);
    await Promise.all([priya.waitForURL(url => url.port === new URL(base).port && url.pathname.startsWith("/settings/tools"), { timeout: 30_000 }), priya.click('a:has-text("Sign in as priya")')]);
    await catalog.waitFor({ timeout: 10_000 });
    if ((await catalog.locator('[data-sso-step-up="confirmed"]').count()) !== 1 || (await catalog.locator('input[type="password"]').count()) !== 0) throw new Error("the step-up still asks priya for a password");
    await catalog.locator('select[name="catalog"]').selectOption("chrome-devtools");
    await kitSave(priya, catalog);
    if (!/Added Chrome DevTools/.test(await priya.locator("main").innerText())) throw new Error("priya's tool wasn't added");
    await settle(priya); await priya.screenshot({ path: join(w.out, "sign-in-step-up.png") });
    // A group that may not enter.
    await priya.context().clearCookies();
    await priya.goto(`${base}/login`);
    await Promise.all([priya.waitForURL(/\/authorize/), priya.click('a[href^="/login/sso"]')]);
    await Promise.all([priya.waitForLoadState("load"), priya.click('a:has-text("Sign in as sam")')]);
    await priya.waitForSelector(".k-refusal [role=alert]");
    if (!/isn.t in a group that may use Toolroll/.test(await priya.locator(".k-refusal [role=alert]").innerText())) throw new Error("the sales group got in");
  } finally {
    await context.close();
    // Off again: the other checks sign in with passwords on the plain sign-in page.
    await page.goto(`${base}/settings/sign-in`);
    await kitSave(page, page.locator("#sign-in-off"), { password: w.passwords.alex });
  }
  const history = rows("SELECT actor, action, outcome, detail FROM action_ledger WHERE source IN ('sign-in','access','policy') ORDER BY id").map(row => `${row.actor}|${row.action}|${row.outcome}`);
  for (const expected of ["alex|sign-in with a provider turned on|changed", "priya|joined|operator", "priya|signed in|Acme SSO", "unknown account|sign-in refused|no matching group", "alex|sign-in with a provider turned off|changed"]) {
    if (!history.includes(expected)) throw new Error(`the ledger lacks ${expected}: ${history.slice(-12).join("; ")}`);
  }
  return { account: "priya" };
});

await journey("flows", SCRIPTED, "Live canvas: someone else sees who's here and a card move without reloading", ["Code steps: a Python file and a Node script get the card, pass on what they print, pick the next zone, and get a secret"], async () => {
  const sam = await signIn("sam");
  try {
    await sam.goto(`${base}/flows/${codeFlow}`); await sam.waitForSelector("[data-zone]");
    const lead = (await flowView(codeFlow)).cards.find(one => one.stage === "call");
    await page.goto(`${base}/flows/${codeFlow}?card=${lead.id}`); await page.waitForSelector("[data-zone]");
    await until("sam to see alex", async () => /alex is looking at/.test(await sam.locator("[data-also-here]").getAttribute("aria-label") ?? ""), { timeoutMs: 15_000, everyMs: 500 });
    await until("alex's face on the card", async () => (await sam.locator(`[data-card="${lead.id}"] [data-card-lookers]`).count()) === 1, { timeoutMs: 10_000, everyMs: 500 });
    // alex moves the card; sam's canvas follows by itself.
    await page.selectOption("#flow-move", "inbox");
    await until("the card to move on sam's screen", async () => (await sam.locator(`[data-zone="inbox"] [data-card="${lead.id}"]`).count()) === 1, { timeoutMs: 15_000, everyMs: 500 });
    await sam.screenshot({ path: join(w.out, "live-canvas.png") });
  } finally {
    w.openPages.splice(w.openPages.indexOf(sam), 1);
    await sam.context().close();
  }
});

// ------------------------------------------------------------------ the demo

await journey("pages", SCRIPTED, "The demo starts with flows already moving, and opens in a browser", [], async () => {
  const demo = spawnOwned("demo", process.execPath, [w.bin, "demo", "--json"], { env: { ...process.env, NODE_OPTIONS: "" }, stdio: ["ignore", "pipe", "pipe"] });
  try {
    const started = await new Promise((done, fail) => {
      let text = "";
      const timer = setTimeout(() => fail(new Error(`the demo didn't start: ${text.slice(0, 300)}`)), 60_000);
      demo.stdout.on("data", chunk => { text += chunk; try { const value = JSON.parse(text.slice(text.indexOf("{"))); clearTimeout(timer); done(value.url === undefined ? value.result ?? value : value); } catch { /* more to come */ } });
    });
    const password = /password: (.*)/.exec(readFileSync(started.login.passwordFile, "utf8"))[1].trim();
    const context = await w.browser.newContext({ viewport: { width: 1440, height: 900 } });
    const visitor = await context.newPage();
    await visitor.goto(`${started.url}/login`);
    await visitor.fill('input[name="name"]', started.login.name); await visitor.fill('input[name="token"]', password);
    await Promise.all([visitor.waitForNavigation(), visitor.press('input[name="token"]', "Enter")]);
    await visitor.goto(`${started.url}/flows`);
    await visitor.getByLabel("Project", { exact: true }).selectOption({ label: "web-console" });
    await visitor.locator("[data-workflow-picker] [data-flow]", { hasText: "Support desk" }).waitFor();
    const text = await visitor.locator("[data-workflow-picker]").innerText();
    await context.close();
    if (!/Customer replies/.test(text) || !/Support desk/.test(text)) throw new Error(`the demo's flows: ${text.slice(0, 300)}`);
  } finally { await stopGroups([demo.pid]); }
});

await journey("pages", SCRIPTED, "The demo lead: type a request, approve, see it build to Ready, complete, at desktop and phone", [], async () => {
  const demo = spawnOwned("demo", process.execPath, [w.bin, "demo", "--json"], { env: { ...process.env, NODE_OPTIONS: "" }, stdio: ["ignore", "pipe", "pipe"] });
  try {
    const started = await new Promise((done, fail) => {
      let text = "";
      const timer = setTimeout(() => fail(new Error(`the demo didn't start: ${text.slice(0, 300)}`)), 60_000);
      demo.stdout.on("data", chunk => { text += chunk; try { const value = JSON.parse(text.slice(text.indexOf("{"))); clearTimeout(timer); done(value.url === undefined ? value.result ?? value : value); } catch { /* more to come */ } });
    });
    if (!/[\\/]toolroll-demo-[^\\/]+$/.test(started.sandbox)) throw new Error(`the sandbox folder is ${started.sandbox}`);
    const password = /password: (.*)/.exec(readFileSync(started.login.passwordFile, "utf8"))[1].trim();
    for (const [width, height, asked] of [[1440, 900, "fix the flaky refund test"], [390, 844, "The payouts page copy is confusing"]]) {
      const context = await w.browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
      context.setDefaultTimeout(30_000);
      const visitor = await context.newPage();
      const errors = [];
      visitor.on("pageerror", error => { if (!SKIPPED_FADE.test(String(error))) errors.push(String(error)); });
      visitor.on("console", message => { if (message.type() === "error" && !/Failed to load resource/.test(message.text()) && !SKIPPED_FADE.test(message.text())) errors.push(message.text()); });
      try {
        await visitor.goto(`${started.url}/login`);
        await visitor.fill('input[name="name"]', started.login.name); await visitor.fill('input[name="token"]', password);
        await Promise.all([visitor.waitForNavigation(), visitor.press('input[name="token"]', "Enter")]);
        await visitor.goto(`${started.url}/chat`);
        const banner = await visitor.locator("body").innerText();
        // A phone gets the one-line banner (a terminal command is no use there); a desk gets the full one, which hands off.
        if (!(width === 1440 ? /Nothing calls a model, reaches outside or costs anything\./ : /Nothing calls a model or costs anything\./).test(banner)) throw new Error(`the demo banner: ${banner.slice(0, 300)}`);
        if (width === 1440 && !/For your own project, run npx toolroll in its folder\./.test(banner)) throw new Error(`the demo banner doesn't hand off: ${banner.slice(0, 300)}`);
        if (width === 1440) {
          await visitor.locator(".demo-hint").waitFor();
          if (await visitor.locator(".demo-suggestions button").count() < 2) throw new Error("the first visit shows no suggestions");
          await settle(visitor); await visitor.screenshot({ path: join(w.out, `demo-hint-${width}.png`) });
        }
        await visitor.fill("#demo-message", asked);
        await Promise.all([visitor.waitForNavigation(), visitor.press("#demo-message", "Enter")]);
        const turn = visitor.locator(".demo-turn").last();
        await turn.locator(".demo-plan").getByText("Boundaries").waitFor();
        await settle(visitor); await visitor.screenshot({ path: join(w.out, `demo-plan-${width}.png`) });
        await Promise.all([visitor.waitForNavigation(), turn.getByRole("button", { name: "Approve" }).click()]);
        // The build moves on its own, live, with no reload: planning, building, checks, Ready.
        await turn.locator(".demo-build").waitFor({ timeout: 5_000 });
        await turn.locator(".demo-result").getByText("Ready", { exact: true }).waitFor({ timeout: 30_000 });
        const result = await turn.locator(".demo-result").innerText();
        if (!/Checks passed\./.test(result) || !/\+\d+ −\d+/.test(result)) throw new Error(`the Ready result: ${result.slice(0, 400)}`);
        if (await turn.locator(".demo-diff-add").count() === 0) throw new Error("the Ready result shows no diff");
        await turn.getByText("Screenshot", { exact: true }).click();
        const loaded = await turn.locator(".demo-evidence img").evaluate(img => img.complete && img.naturalWidth > 0 ? img.naturalWidth
          : new Promise(done => { img.onload = () => done(img.naturalWidth); img.onerror = () => done(0); setTimeout(() => done(img.naturalWidth), 10_000); }));
        if (loaded < 320) throw new Error("the result's screenshot didn't load");
        await turn.getByText("Screenshot", { exact: true }).click();
        const overflow = await visitor.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        if (overflow > 1) throw new Error(`the page scrolls sideways by ${overflow}px at ${width} wide`);
        await turn.locator(".demo-result").scrollIntoViewIfNeeded();
        await settle(visitor); await visitor.screenshot({ path: join(w.out, `demo-ready-${width}.png`) });
        await Promise.all([visitor.waitForNavigation(), turn.getByRole("button", { name: "Complete" }).click()]);
        await turn.locator(".demo-result").getByText("Complete", { exact: true }).waitFor();
        await turn.getByText("That's the whole loop").waitFor();
        // ...and so does its last step.
        const handoff = await turn.locator("[data-demo-handoff]").innerText();
        if (!handoff.includes("npx toolroll") || handoff.includes("npx toolroll up")) throw new Error(`the demo's last step: ${handoff}`);
        await turn.locator("[data-demo-handoff]").scrollIntoViewIfNeeded();
        await settle(visitor); await visitor.screenshot({ path: join(w.out, `demo-complete-${width}.png`) });
        if (errors.length > 0) throw new Error(`browser errors at ${width} wide: ${errors.join(" | ").slice(0, 400)}`);
      } finally { await context.close(); }
    }
  } finally { await stopGroups([demo.pid]); }
});

await journey("pages", SCRIPTED, "One-tap release approval: the push's locator opens one sheet with GitHub CI, what approving does, what changed and every term; it approves on your iPhone, never with a password; a card that changed refuses and shows the new one; an expired sign-in comes back to it; on a phone the iPhone button stays in view", [], async () => {
  // A release of the shop, filed as `toolroll release` files one (task add, then task scope --release): its branch has
  // many commits with long subjects (synthetic, labelled), and its checks run outside the sandbox, so it seals a release
  // check's purpose, as Toolroll's own releases do.
  const gitShop = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  const seed = gitShop("rev-parse", "HEAD");
  gitShop("checkout", "-q", "-b", "release/shop-1.0.1");
  for (let n = 1; n <= 30; n += 1) {
    writeFileSync(join(repo, `notes-${n}.md`), `note ${n}\n`);
    gitShop("add", "."); gitShop("commit", "-qm", `Synthetic journey commit ${n}: tidy the shop's checkout flow so a long subject wraps on a phone without pushing the page sideways`);
  }
  const candidate = gitShop("rev-parse", "HEAD");
  gitShop("checkout", "-q", "main");
  // The plane's record of the last verified release (the seed commit), so the change list reads verified Git objects.
  sql(`INSERT INTO release_authority (repo, generation, version, pr, branch, base, anchor_task, anchor_digest, approved_sha, approved_tree, tip_sha, tip_task, policy_json, policy_digest, verify_command, verify_digest, access_digest, state, expires_at, created_at)
    VALUES ('${repo}', 1, '1.0.0', 6, 'b', 'main', 't', 'd', '${seed}', '${seed}', '${seed}', 't', '{}', 'p', 1, 'v', 'a', 'merged', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    INSERT INTO release_operation (id, authority, kind, task_id, candidate, epoch, state, external_ref, reserved_at, finished_at)
    VALUES ('op-journey', (SELECT max(id) FROM release_authority), 'merge', 't', '${seed}', 1, 'succeeded', '${seed}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');`);
  const id = `release-1.0.1-${candidate.slice(0, 7)}`;
  cli(["task", "add", "Release 1.0.1", "--id", id, "--repo", repo, "--checks", "full", ...auth]);
  if (process.platform === "win32") cli(["project", "check-access", "--repo", repo, "unsandboxed", ...auth]);
  cli(["task", "scope", id, "--candidate", candidate, "--goal", `Verify shop 1.0.1 (release/shop-1.0.1 at ${candidate}) passes the approved release check before it is deployed, merged, tagged and published.`,
    "--acceptance", "The approved release check passes on the candidate commit|check", "--release", "1.0.1:7:release/shop-1.0.1", ...auth]);
  // Home (docs/plans/home-other-asks.md): the release waits in Approve a release and a flow card in an approval zone in
  // Flow decisions, each group with its exact count, and each row's one link opens its own page; neither is decided here.
  const purchases = await newFlow("Purchases", [
    { id: "decide", title: "Anyone decides", kind: "approval", zone: zone(0), ...none, next: "done", onFail: null },
    { id: "done", title: "Done", kind: "done", zone: zone(360), ...none, next: null, onFail: null },
  ], "decide");
  await addCard("Buy a label printer", "For the shipping desk.");
  const printer = await until("the card to wait for a decision", async () => (await flowView(purchases)).cards.find(one => one.title === "Buy a label printer" && one.canDecide), { timeoutMs: 30_000 });
  // Work (S2a) holds both under Decide, each row once, with the group's exact count.
  await page.goto(`${base}/`); await page.waitForSelector("[data-work]");
  const decide = page.locator('[data-group="decide"]');
  const decideRows = await decide.locator("[data-row]").evaluateAll(all => all.map(one => one.getAttribute("data-row")));
  const decideCount = Number(await decide.locator(".k-grp .k-count").first().innerText());
  if (!decideRows.includes(id) || !decideRows.includes(`flow:${printer.id}`) || decideCount < decideRows.length) throw new Error(`Work's Decide: ${JSON.stringify({ decideRows, decideCount })}`);
  if (await page.locator(`[data-row="${id}"]`).count() !== 1) throw new Error("Work lists the release twice");
  await shot("home-release-and-flow-decisions");
  for (const [row, label, lands] of [[id, "Review the release", url => url.pathname === `/t/${id}/release`], [`flow:${printer.id}`, "Open the card", url => url.pathname === `/flows/${purchases}` && url.searchParams.get("card") === String(printer.id)]]) {
    await page.goto(`${base}/`); await page.waitForSelector("[data-work]");
    await page.locator(`[data-work] [data-row="${row}"] .k-row-t`).click();
    const pane = page.locator("[data-work-panel]");
    if (await pane.locator("[data-home-approval], [data-home-approve], [data-work-accept]").count() > 0) throw new Error(`Work offers an approval for ${row}`);
    await Promise.all([page.waitForURL(lands, { timeout: 15_000 }), pane.getByRole("link", { name: label }).click()]);
  }
  // Held, so the worker leaves it alone once it is approved: this journey checks the approval, not the release.
  cli(["task", "hold", id, "--reason", "journey: approval only", ...auth]);
  const ref = rows(`SELECT id FROM task_ref WHERE external_id = '${id}'`)[0].id;
  const problems = [];
  try {
    // Desktop: the push's opaque locator lands on the sheet.
    await page.goto(`${base}/approve/${ref}`);
    await page.waitForURL(url => url.pathname === `/t/${id}/release`, { timeout: 15_000 });
    await settle(page);
    const text = await page.locator("main, body").first().innerText();
    for (const words of ["Ready for your approval", "hasn't been read yet", process.platform === "win32" ? "full access to this computer" : "access to this computer and the network", "Every later commit asks again", "What changed: 30 commits", "Every term"]) {
      if (!text.includes(words)) problems.push(`the sheet doesn't say "${words}"`);
    }
    // No iPhone yet: the sheet offers its setup, not a prompt nobody can answer. Then a paired phone with its passkey.
    if ((await page.locator('form[data-release-approve] a[href="/settings/phone"]', { hasText: "Set up your iPhone" }).count()) !== 1) problems.push("without an iPhone the sheet doesn't offer to set one up");
    if ((await page.locator("[data-release-phone-push]").count()) !== 0) problems.push("without an iPhone the sheet still offers to send it a prompt");
    await shot("release-sheet-no-phone-desktop");
    const { id: workspace, recovery_generation: generation } = rows("SELECT workspace_id AS id, recovery_generation FROM workspace_identity")[0];
    const paired = new Date().toISOString();
    sql(`INSERT INTO companion_paired_device (device_id, account_name, device_name, phone_static_pub, device_relay_pub, device_psk, recovery_generation, account_generation, created_at, activated_at)
      SELECT 'journey-release-phone', name, 'iPhone', 'journey', 'journey', 'journey', '${generation}', generation, '${paired}', '${paired}' FROM approver WHERE name = 'alex';
      INSERT INTO account_passkeys (credential_id, workspace_id, account_name, user_handle, public_key_spki, sign_count, label, created_at, recovery_generation)
      VALUES ('journey-release-passkey', '${workspace}', 'alex', 'journey', 'journey', 0, 'iPhone', '${paired}', '${generation}');
      INSERT OR IGNORE INTO companion_access (singleton, enabled, hosted_relay, changed_by, changed_at) VALUES (1, 1, NULL, 'journey-release', '${paired}')`);
    await page.reload();
    await settle(page);
    if ((await page.locator('form[data-release-approve] [data-release-phone-push]').count()) !== 1) problems.push("the sheet doesn't have exactly one Approve on your iPhone button");
    if ((await page.locator('form[data-release-approve] input[name="token"]').count()) !== 0) problems.push("the release sheet still asks for a password");
    // A typed password never approves a release (only a live passkey tap on the iPhone does).
    const typed = await post(`/t/${id}/approve`, { sheet: "release", token: w.passwords.alex });
    if (typed.status < 400) problems.push(`a typed password on the release answered ${typed.status}`);
    if (rows(`SELECT approved_at FROM task_scope WHERE task_id = '${id}'`)[0].approved_at !== null) problems.push("a typed password approved the release");
    await page.locator("summary", { hasText: "What changed" }).click();
    await shot("release-sheet-desktop");
    // The card changes while it is open (the coordinator's CI reading lands): Approve refuses and shows the new card.
    sql(`INSERT INTO action_ledger (at, actor, repo, task_id, run_id, action, outcome, source, detail) VALUES ('${new Date().toISOString()}', 'toolroll', '${repo}', '${id}', NULL, 'release CI observed', 'running', 'work',
      '${JSON.stringify({ v: 1, candidate, state: "running", failed: [], runs: [{ id: 1, name: "Unit tests", status: "queued", conclusion: null }] })}')`);
    // Sending the changed card to the iPhone refuses in words; reloading shows the new card.
    await page.click('form[data-release-approve] [data-release-phone-push]');
    await page.waitForFunction(() => /changed since the page loaded/.test(document.body.innerText), null, { timeout: 15_000 }).catch(() => problems.push("a changed card didn't refuse in words"));
    await page.reload();
    await settle(page);
    const stale = await page.locator("main, body").first().innerText();
    if (!stale.includes("0 of 1 checks finished")) problems.push("the reloaded sheet doesn't show the new CI reading");
    if (rows(`SELECT approved_at FROM task_scope WHERE task_id = '${id}'`)[0].approved_at !== null) problems.push("a changed card was approved");
    await shot("release-sheet-stale-desktop");
    // An expired sign-in: the sheet asks to sign in again, and comes back to the sheet.
    const later = await w.browser.newContext({ viewport: { width: 1440, height: 900 } });
    const guest = await later.newPage();
    const asked = await guest.goto(`${base}/t/${id}/release`);
    if (!guest.url().includes("/login")) problems.push(`a signed-out visit to the sheet answered ${asked?.status()} at ${guest.url()}`);
    await guest.fill('input[name="name"]', "alex"); await guest.fill('input[name="token"]', w.passwords.alex);
    await Promise.all([guest.waitForURL(url => url.origin === base && !url.pathname.startsWith("/login")), guest.press('input[name="token"]', "Enter")]);
    if (new URL(guest.url()).pathname !== `/t/${id}/release`) await guest.goto(`${base}/t/${id}/release`);
    if (!(await guest.locator("body").innerText()).includes("Ready for your approval")) problems.push("signing in again didn't come back to the sheet");
    await later.close();
    // A phone: no sideways scroll with the long subjects, no password field, and the iPhone button in view.
    const phone = await alexPhone();
    await phone.goto(`${base}/approve/${ref}`);
    await phone.waitForURL(url => url.pathname === `/t/${id}/release`, { timeout: 15_000 });
    await settle(phone);
    await phone.locator("summary", { hasText: "What changed" }).click();
    const wide = await phone.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    if (wide > 2) problems.push(`the sheet scrolls sideways on a phone by ${wide}px`);
    await settle(phone);
    await phone.screenshot({ path: join(w.out, "release-sheet-phone.png"), fullPage: true });
    if ((await phone.locator('form[data-release-approve] input[name="token"]').count()) !== 0) problems.push("the phone's release sheet asks for a password");
    await phone.setViewportSize({ width: 390, height: 480 });
    const button = phone.locator('form[data-release-approve] [data-release-phone-push]');
    await button.scrollIntoViewIfNeeded();
    const press = await button.boundingBox();
    if (press === null || press.y + press.height > 480) problems.push(`on a phone, Approve on your iPhone isn't in view (${JSON.stringify(press)})`);
    await phone.screenshot({ path: join(w.out, "release-sheet-phone-button.png") });
    // Nothing approves the release but the passkey tap on the iPhone itself (covered by the companion's own tests).
    if (rows(`SELECT approved_at FROM task_scope WHERE task_id = '${id}'`)[0].approved_at !== null) problems.push("the release was approved without a passkey");
    await phone.setViewportSize({ width: 390, height: 844 });
    await putPhoneDown();
  } finally {
    sql("DELETE FROM account_passkeys WHERE credential_id = 'journey-release-passkey'; DELETE FROM companion_paired_device WHERE device_id = 'journey-release-phone'; DELETE FROM companion_access WHERE changed_by = 'journey-release'");
    cli(["task", "archive", id, ...auth], { ok: [0, 1, 2, 3] });
    cli(["project", "check-access", "--repo", repo, "sandboxed", ...auth], { ok: [0, 1, 2, 3] });
  }
  if (problems.length > 0) throw new Error(problems.join("; "));
});

await journey("pages", SCRIPTED, "A running release check: a release stopped at Approval reads Stopped; once its check runs, its panel and status say the check is running, on desktop and phone", [], async () => {
  // A prepared candidate whose project check runs until this journey says it has read the page (a gate file it makes
  // after the desktop and phone reads), so the page is read while the check really runs and the check ends the moment
  // the journey is done with it. Bounded at a minute, then it fails: it never waits on a clock for the journey.
  // In the run's own world: the check runs in the agent guard, which hides Toolroll's package folder, this output included.
  const gate = join(w.root, `release-check-gate-${process.pid}`);
  rmSync(gate, { force: true });
  const gitShop = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  gitShop("checkout", "-q", "-b", "release/shop-1.0.2");
  const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
  writeFileSync(join(repo, "package.json"), `${JSON.stringify({ ...manifest, scripts: { ...manifest.scripts, test: `n=0; while [ ! -e ${JSON.stringify(gate)} ] && [ $n -lt 300 ]; do sleep 0.2; n=$((n+1)); done; [ -e ${JSON.stringify(gate)} ]` } }, null, 2)}\n`);
  gitShop("add", "package.json"); gitShop("commit", "-qm", "Synthetic journey commit: a check that takes a while");
  const candidate = gitShop("rev-parse", "HEAD");
  gitShop("checkout", "-q", "main");
  const id = `release-1.0.2-${candidate.slice(0, 7)}`;
  cli(["task", "add", "Release 1.0.2", "--id", id, "--repo", repo, "--checks", "full", ...auth]);
  cli(["task", "scope", id, "--candidate", candidate, "--goal", `Verify shop 1.0.2 at ${candidate} passes its check.`, "--acceptance", "The check passes on the candidate commit|check", ...auth]);
  // `toolroll release` got as far as Approval and stopped there (synthetic), and nothing has happened since.
  const stoppedAt = new Date().toISOString();
  sql(`INSERT INTO release_step (task_id, tag, version, pr, step, state, started_at, ended_at, detail, updated_at) VALUES
    ('${id}', 'v1.0.2', '1.0.2', 8, 'gate', 'done', '${stoppedAt}', '${stoppedAt}', NULL, '${stoppedAt}'),
    ('${id}', 'v1.0.2', '1.0.2', 8, 'approval', 'failed', '${stoppedAt}', '${stoppedAt}', 'Nobody approved it in time.', '${stoppedAt}');`);
  const panel = on => on.locator('[aria-label="Release"]');
  const problems = [];
  try {
    await page.goto(`${base}/t/${id}`);
    await panel(page).waitFor({ timeout: 15_000 });
    if (await panel(page).getAttribute("data-release") !== "failed" || !(await panel(page).innerText()).includes("Stopped at Approval")) problems.push(`before anything moved the panel read: ${(await panel(page).innerText()).slice(0, 200)}`);
    await shot("release-stopped-desktop");
    const shown = cli(["task", "show", id]);
    const digest = shown.scope.digest;
    cli(["task", "approve", id, "--yes", "--digest", digest, "--terms", shown.approvalTerms, ...auth]);
    const running = await until("the release's check to start", async () => {
      const one = latestBuild(id);
      return one && !one.finished_at && rows(`SELECT 1 FROM run_check WHERE run = ${one.id} AND status IS NOT NULL`).length === 0 && rows(`SELECT 1 AS hit FROM run_process WHERE run = ${one.id} AND exited_at IS NULL LIMIT 1`).length > 0 ? one : null;
    }, { timeoutMs: 120_000, everyMs: 250 });
    const reads = async on => {
      await on.goto(`${base}/t/${id}`);
      await panel(on).waitFor({ timeout: 15_000 });
      const text = await panel(on).innerText(), body = await on.locator("body").innerText();
      if (await panel(on).getAttribute("data-release") !== "running") problems.push(`the running panel is ${await panel(on).getAttribute("data-release")}`);
      if (/Stopped at|Failed/.test(text)) problems.push(`the running panel still reads: ${text.slice(0, 200)}`);
      if (!text.includes("Release check · Step")) problems.push(`the panel doesn't say the check: ${text.slice(0, 200)}`);
      if (!/release check|project check/i.test(body) || /an agent/i.test(body)) problems.push(`the page's status: ${body.slice(0, 300)}`);
      if (await on.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)) problems.push("the running release page scrolls sideways");
    };
    await reads(page);
    await shot("release-check-running-desktop");
    const phone = await alexPhone();
    await reads(phone);
    await phone.screenshot({ path: join(w.out, "release-check-running-phone.png"), fullPage: true });
    await putPhoneDown();
    // Both reads are done: let the check end.
    writeFileSync(gate, "read\n");
    await until("the check to finish", async () => latestBuild(id)?.finished_at != null ? true : null, { timeoutMs: 120_000, everyMs: 500 });
    // The exact build whose check was read running passed it: the gate (not the 60 s bound) ended it.
    const result = rows(`SELECT status, exit_code FROM run_check WHERE run = ${running.id}`)[0];
    if (result?.status !== "passed" || result.exit_code !== 0) problems.push(`the running build ${running.id}'s check ended ${JSON.stringify(result)}, not passed`);
    return { run: running.id };
  } finally {
    writeFileSync(gate, "done\n");
    cli(["task", "archive", id, ...auth], { ok: [0, 1, 2, 3] });
    // oxlint-disable-next-line no-unsafe-finally -- what the journey found is its verdict, after the task is archived
    if (problems.length > 0) throw new Error(problems.join("; "));
  }
});

await journey("pages", SCRIPTED, "Signing out ends the session: pages ask to sign in again", [], async () => {
  const sam = await signIn("sam");
  await watchHydration(sam);
  await sam.goto(`${base}/chat`);
  await untilHydrated(sam);
  // The rail's account menu → Sign out.
  await sam.locator('.so-rail .so-acct button[aria-label="Account"]').click();
  await Promise.all([sam.waitForURL(url => url.pathname === "/login"), sam.locator(".k-pop-menu .k-menu button", { hasText: "Sign out" }).click()]);
  if (!sam.url().includes("/login")) throw new Error(`signing out went to ${sam.url()}`);
  const answer = await sam.request.get(`${base}/flows`, { maxRedirects: 0 });
  w.openPages.splice(w.openPages.indexOf(sam), 1);
  await sam.context().close();
  if (answer.status() < 300 || answer.status() >= 400) throw new Error(`after signing out, /flows answered ${answer.status()}`);
});

// ------------------------------------------------------------------ onboarding (docs/design/onboarding.md)

/**
 * A stranger's first ten minutes, from an empty home folder: `toolroll up` run in a repository at a real terminal
 * (a pseudo-terminal, no coding agent above it), the browser it opens, and nothing typed but the request. The agent
 * CLIs on the PATH are only the ones a journey puts there: `claude` is this computer's own Claude Code, run with its
 * own home so its sign-in is the real one. Screenshots at 1440 and 390 of each step land in the output folder.
 */
const realClaude = (() => { try { return execFileSync("/bin/sh", ["-c", "command -v claude"], { encoding: "utf8" }).trim() || null; } catch { return null; } })();
const fresh = {};
/** Every fresh install started, so each one is stopped whichever journeys pass, fail or time out. */
const installs = [];
async function freshInstall(name, { claude, crewModels = false, laptop = false, agents = null }) {
  // An install's console socket lives under its home folder: a short root keeps it under the socket path limit (macOS's
  // own temp folder is too deep), so `toolroll open` finds the console as it would on a real laptop, and `up` has
  // nothing to say about the folder's depth.
  const root = realpathSync(makeTempRoot(laptop ? "tr-es-" : `tr-ob-${name}-`, { keep: flag("--keep"), parent: "/tmp" }));
  const home = join(root, "home"), shop = join(root, "shop"), bin = join(root, "bin"), opened = join(root, "opened.html"), log = join(root, "terminal.log");
  for (const one of [home, shop, bin]) mkdirSync(one);
  // A stranger's computer (isolated-env.mjs): its home, temp and bin here, an allowlisted PATH (this bin, then approved
  // tools: no agent CLI but the one a journey puts in this bin), recording openers and gh, refusing supervisors.
  const computer = isolatedEnvironment({ root });
  ownRoot(root);
  const signIn = () => {
    // This computer's Claude Code, with its own home and user (its sign-in lives in the user's keychain).
    const user = JSON.stringify(process.env.USER ?? "");
    writeFileSync(join(bin, "claude"), `#!/bin/sh\nHOME=${JSON.stringify(homedir())} USER=${user} LOGNAME=${user} exec ${JSON.stringify(realClaude)} "$@"\n`);
    chmodSync(join(bin, "claude"), 0o755);
  };
  if (claude) signIn();
  // The browser `up` opens: the one-time link goes into a 0600 page handed to the platform's own opener (eight k1), never
  // printed and never in any program's arguments. This stand-in takes that opener's place; the journey's browser
  // follows the page as a browser would (openedLink). TOOLROLL_BROWSER_COMMAND stays for plain addresses only, and must
  // never be handed a sign-in link.
  signInOpenerStandIn(bin, opened);
  writeFileSync(join(bin, "open-browser"), `#!/bin/sh\nprintf '%s\\n' "$1" >> ${JSON.stringify(join(root, "plain-opened.txt"))}\n`);
  chmodSync(join(bin, "open-browser"), 0o755);
  // A small project with a test and one note to fix.
  writeFileSync(join(shop, "package.json"), JSON.stringify({ name: "shop", version: "1.0.0", type: "module", scripts: { test: "node --test" } }, null, 2) + "\n");
  mkdirSync(join(shop, "src")); mkdirSync(join(shop, "test"));
  writeFileSync(join(shop, "src/math.js"), "// TODO: add a subtract(a, b) function next to add\nexport const add = (a, b) => a + b;\n");
  writeFileSync(join(shop, "test/math.test.js"), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/math.js';\n\ntest('adds', () => assert.equal(add(2, 3), 5));\n");
  writeFileSync(join(shop, "README.md"), "# Shop\n\nA tiny shop library.\n");
  const git = (...args) => execFileSync("git", ["-C", shop, ...args], { stdio: "ignore" });
  git("init", "-q", "-b", "main"); git("add", "."); git("-c", "user.name=Sam Rivera", "-c", "user.email=sam@example.invalid", "commit", "-qm", "First version");
  const env = { ...computer.env, LANG: "en_US.UTF-8", TERM: "xterm-256color",
    TOOLROLL_BROWSER_COMMAND: join(bin, "open-browser"), TOOLROLL_NO_PLAN_PROBE: "1",
    GIT_AUTHOR_NAME: "Sam Rivera", GIT_AUTHOR_EMAIL: "sam@example.invalid", GIT_COMMITTER_NAME: "Sam Rivera", GIT_COMMITTER_EMAIL: "sam@example.invalid" };
  // Checked right before each process starts (spawnOwned → checkedEnv).
  const terminal = () => existsSync(log) ? readFileSync(log, "utf8").replace(/\r/g, "").replace(/\^D\x08\x08/g, "") : "";
  // A laptop install starts from the home folder (no repository: `up --laptop` uses ~/Projects), as bare `toolroll` would.
  const install = { root, home, shop, bin, terminal, signIn, env, log, opened, laptop, cwd: laptop ? home : shop, groups: [], stopped: false };
  // Stops `script` and `up`, each with its whole process group; once is enough, and it is safe to ask again.
  install.stop = async () => { if (install.stopped) return; install.stopped = true; await stopGroups(install.groups); };
  installs.push(install);
  try {
    // A port that is taken by the time `up` binds it (something else got it first) is a refusal `up` prints at once:
    // the install starts again on another port.
    for (let attempt = 1; ; attempt += 1) {
      install.port = await freePort();
      install.base = `http://127.0.0.1:${install.port}`;
      // More agents on this computer (a journey's own stand-ins and their files), in place before `up` first looks.
      if (agents !== null) agents({ bin, home });
      const ended = await startUp(install, { name, env, log, opened, upPid: join(root, "up.pid"), go: join(root, "up.go") });
      if (ended === null) break;
      if (attempt >= 3 || !/port \d+ is taken/.test(ended)) throw new Error(`${name}: toolroll up ended before it opened the browser — ${ended}`);
      // Started again from an empty home folder, as the first try did.
      await stopGroups(install.groups.splice(0));
      rmSync(home, { recursive: true, force: true }); mkdirSync(home);
    }
    const state = (() => { for (const one of [join(home, ".config", "toolroll"), join(home, ".toolroll"), join(home, ".config", "standing-orders")]) if (existsSync(join(one, "orders.db"))) return one; throw new Error(`no database under ${home}`); })();
    Object.assign(install, { state, db: join(state, "orders.db"), link: openedLink(install) });
    if (laptop) return install;
    // Not yet automatic (see the onboarding handoff): a fresh install has no exact crew models (approvals bind exact
    // routing, so a first task would wait at Plan) and no project check (so a result could never be Ready). The setup a
    // person does once, from the terminal, before anything is filed.
    if (crewModels) {
      const [who, secret] = readFileSync(savedLoginOf(state), "utf8").trim().split(" ");
      const toolroll = (...args) => execFileSync(process.execPath, [w.bin, ...args, "--as", who, "--token", secret, "--db", join(state, "orders.db")], { stdio: "ignore", env: checkedEnv(env) });
      for (const phase of ["plan", "build", "repair", "review"]) toolroll("config", "set", phase, "--provider", "claude", "--model", "sonnet");
      toolroll("verify", "set", "--repo", realpathSync(shop), "--command", "npm test", "--timeout-seconds", "120", "--yes");
      // Inside the plane's macOS check fence, as the world itself does (e2e-kit insideFence): this throwaway install's
      // agents run inside the check's own sandbox.
      if (insideFence()) toolroll("config", "unconfined-agents", "allow");
    }
    return install;
  } catch (error) {
    await install.stop();
    throw error;
  }
}
const shellWord = text => `'${String(text).replace(/'/g, "'\\''")}'`;
/** The sign-in address the install's last browser open carried (signInLinkFrom: the page the opener stand-in was handed,
 * followed as a browser would; it throws if the opener ever got a link or a code in its arguments), or null. Plain
 * opens through TOOLROLL_BROWSER_COMMAND must never carry one either. */
function openedLink(install) {
  const plain = join(install.root, "plain-opened.txt");
  if (existsSync(plain) && readFileSync(plain, "utf8").includes("/login/once/")) throw new GiveUp("TOOLROLL_BROWSER_COMMAND was handed a sign-in link");
  return signInLinkFrom(install.opened);
}
/**
 * `script` running `/bin/sh -c inner` at a pseudo-terminal, quietly, its typescript thrown away. BSD's (macOS) takes the
 * command as words after the file; util-linux's (Linux) takes one shell command with -c, run by $SHELL — unset in a
 * fresh install's environment, so /bin/sh — and -e passes on its exit status. Either way /bin/sh runs `inner` directly.
 */
const scriptCommand = inner => process.platform === "darwin" || process.platform.endsWith("bsd")
  ? `script -q /dev/null /bin/sh -c ${shellWord(inner)}`
  : `script -qec ${shellWord(inner)} /dev/null`;
/**
 * `toolroll up` at a real terminal, as a person starts it: `script` gives it one (a pseudo-terminal, and a session and
 * so a process group of its own). The shell that starts `script` exits at once, so nothing of this run is above `up`:
 * it walks the programs above it to tell whether a coding agent started it (then it opens no browser), and with this
 * run in between that would turn on whatever runs the run. `up` waits for the word to go until that shell has gone.
 * Both process groups (`script`'s and `up`'s) belong to the install. Resolves null once `up` has opened the browser,
 * or what it printed when it ended first.
 */
async function startUp(install, { name, env, log, opened, upPid, go }) {
  for (const one of [opened, upPid, go, log]) rmSync(one, { force: true });
  const up = [process.execPath, ...w.signedIn, w.bin, "up", ...(install.laptop ? ["--laptop"] : []), "--port", String(install.port), "--for", String(40 * 60_000)].map(shellWord).join(" ");
  const inner = `echo $$ > ${shellWord(upPid)}; while [ ! -e ${shellWord(go)} ]; do sleep 0.05; done; exec ${up}`;
  const shell = spawnOwned(`script for toolroll up (${name})`, "/bin/sh", ["-c", `cd ${shellWord(install.cwd ?? install.shop)} && exec ${scriptCommand(inner)} < /dev/null > ${shellWord(log)} 2>&1 &`], { stdio: "ignore", env });
  install.groups.push(shell.pid);
  await new Promise(done => { if (shell.exitCode !== null) done(); else shell.once("exit", done); });
  const running = () => groupAlive(shell.pid);
  await until(`${name}: the terminal to start toolroll up`, async () => { if (existsSync(upPid) && readFileSync(upPid, "utf8").endsWith("\n")) return true; if (!running()) throw new GiveUp(`script ended: ${install.terminal().slice(-300)}`); return false; }, { timeoutMs: 60_000, everyMs: 100 });
  install.groups.push(own(Number(readFileSync(upPid, "utf8")), `toolroll up (${name})`));
  writeFileSync(go, "");
  // The real signal is `up` opening the browser, or `up` ending; the time limit is only a backstop for a hung start.
  let ended = null;
  await until(`${name}: toolroll up to open the browser`, async () => {
    if (openedLink(install)?.startsWith(install.base)) return true;
    if (!running()) { ended = install.terminal().trim().slice(-400) || "it printed nothing"; return true; }
    return false;
  }, { timeoutMs: 10 * 60_000, everyMs: 250, seen: install.terminal });
  return ended;
}
/** A screenshot at 1440 and at 390 of the same page, settled. */
async function bothSizes(on, name, prefix = "onboarding") {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    await on.setViewportSize({ width, height });
    // Laid out at the new size: two frames after the resize, then any animation it started.
    await settle(on);
    const overflow = await on.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (overflow > 1) throw new Error(`${name} scrolls sideways by ${overflow}px at ${width} wide`);
    await on.screenshot({ path: join(w.out, `${prefix}-${name}-${width}.png`) });
  }
  await on.setViewportSize({ width: 1440, height: 900 });
}
/** The terminal as the person saw it, drawn for the screenshots (the captured output, verbatim). */
async function terminalShot(text, name) {
  const context = await w.browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: "dark" });
  const on = await context.newPage();
  const lines = text.split("\n").map(one => one.replace(/&/g, "&amp;").replace(/</g, "&lt;")).join("\n");
  await on.setContent(`<!doctype html><meta name="viewport" content="width=device-width"><title>Terminal</title><body style="margin:0;background:#0b0b0b;color:#ededed;font:14px/1.6 ui-monospace,Menlo,monospace">` +
    `<p style="margin:0;padding:10px 16px;color:#a1a1a1;font:12px system-ui;border-bottom:1px solid #262626">Captured terminal output, toolroll up in ~/shop (onboarding journey)</p>` +
    `<pre style="margin:0;padding:16px;white-space:pre-wrap;overflow-wrap:anywhere">$ npx toolroll up\n${lines}</pre></body>`);
  await bothSizes(on, name);
  await context.close();
}
const freshRows = (db, query) => JSON.parse(execFileSync("sqlite3", ["-json", db, query], { encoding: "utf8" }).trim() || "[]");

await journey("onboarding", SCRIPTED, "A fresh install with Claude Code signed in reaches a filed first task without a password or a form", [], async () => {
  if (realClaude === null) throw new Skip("needs Claude Code installed and signed in on this computer");
  const install = fresh.claude = await freshInstall("claude", { claude: true, crewModels: true });
  // 1. Three lines: where it is, that it opens signed in, and what to do if it doesn't. No password, no link.
  await until("the three-line greeting", async () => /Opening it in your browser now/.test(install.terminal()), { timeoutMs: 30_000, seen: install.terminal });
  // On Linux without a delegated cgroup the first start also says, once, that agents run without process containment
  // (containment.ts containmentNotice, #383): that sentence is the install's own news, not part of the greeting.
  const said = install.terminal().split("\n").filter(one => one.trim() !== "" && !one.startsWith("Agents run without Linux process containment on this machine"));
  const [account, password] = readFileSync(savedLoginOf(install.state), "utf8").trim().split(" ");
  // Four lines (#276): the password line is an exact, quoted command to read the saved file, never the password.
  const greeting = said.slice(said.findIndex(one => one.startsWith("Toolroll is on ")), said.findIndex(one => one.startsWith("Toolroll is on ")) + 4);
  if (greeting.length !== 4 || greeting[0] !== `Toolroll is on ${install.base}/` || greeting[1] !== "Opening it in your browser now, already signed in." || greeting[2] !== `If it doesn't open, go to that address and sign in as ${account}.`
    || !greeting[3].startsWith("Your password: run `cat -- '/") || !greeting[3].endsWith("/up-login.txt'`")) throw new Error(`the greeting: ${said.join(" | ")}`);
  // After the greeting, a first start says which coding agents it found (first-run-detect.ts formatFirstRunAgentsTable,
  // b1c44d6a): an "Agents:" line and one indented line for each agent it checked. Claude Code is signed in here.
  const agentsAt = said.findIndex(one => one.startsWith("Agents: "));
  const rows = agentsAt === -1 ? [] : said.slice(agentsAt + 1);
  const end = rows.findIndex(one => !one.startsWith("  "));
  const table = agentsAt === -1 ? [] : [said[agentsAt], ...rows.slice(0, end < 0 ? rows.length : end)];
  if (agentsAt !== -1 && !table.some(one => /✓ Claude Code \(ready/.test(one))) throw new Error(`the agents it found: ${table.join(" | ")}`);
  if (said.length - table.length > 5) throw new Error(`more than the greeting was printed: ${said.join(" | ")}`);
  if (install.terminal().includes(password) || install.terminal().includes("/login/once/")) throw new Error("the terminal shows the password or the sign-in link");
  await terminalShot(said.join("\n"), "1-terminal");
  // 2. The browser opens signed in, on Chat.
  const context = await w.browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const on = await context.newPage();
  install.page = on;
  w.openPages.push(on);
  on.on("pageerror", error => { if (!SKIPPED_FADE.test(String(error))) w.problems.push(`fresh install on ${on.url()}: ${String(error)}`); });
  const visited = [];
  on.on("framenavigated", frame => { if (frame === on.mainFrame()) visited.push(new URL(frame.url()).pathname); });
  await on.goto(install.link);
  if (new URL(on.url()).pathname !== "/chat") throw new Error(`the link landed on ${on.url()}`);
  if (visited.includes("/login")) throw new Error(`a sign-in page came up: ${visited.join(" → ")}`);
  // 3. The lead is already on with the Claude Code sign-in; 4. how it works, once, above the composer, with first tasks.
  await waitFor(on.locator("[data-lead-line]"), "the line saying what runs the lead", { timeoutMs: 30_000, seen: async () => (await on.locator("main").innerText()).slice(0, 400) });
  const lead = await on.locator("[data-lead-line]").innerText();
  if (lead !== "Chat uses your Claude Code sign-in · Change") throw new Error(`the lead line: ${lead}`);
  if (await on.locator('a[href="/settings/lead"]', { hasText: "Change" }).count() !== 1) throw new Error("no Change link to Settings → Lead");
  // How it works is the empty chat's own sentence now (lead-chat.tsx ChatEmpty), above the first tasks.
  const intro = await on.locator("[data-chat-empty] > p").first().innerText();
  if (!intro.startsWith("Ask for a change. You approve a short plan;")) throw new Error(`how it works: ${intro}`);
  const firstTasks = on.locator("[data-first-tasks] button");
  if (await firstTasks.count() !== 3) throw new Error(`${await firstTasks.count()} first tasks`);
  if (await on.locator('input[type="password"], form[action="/chat/config"]').count() > 0) throw new Error("Chat asks for a password or shows the setup form");
  await bothSizes(on, "2-chat-signed-in");
  // The lead's answer to the first request: the task, as a card to confirm; then the plan and the build it leads to.
  script(
    { role: "lead", when: [/File it as a task\./], answer: { steps: [
      { text: "Checking what can run here.", calls: [{ name: "get_capabilities" }, { name: "list_repos" }] },
      { text: "I'll draft that as a task.", calls: [{ name: "propose_task", arguments: { repo: "r1", title: "Add subtract(a, b) next to add", goal: "Add subtract(a, b) to src/math.js next to add, as the TODO says, with a test.",
        acceptance: [{ id: "c1", statement: "subtract(a, b) returns a minus b, with a test", evidence: ["check"] }], planning: "auto" } }] },
      { text: "Here's the task: confirm it and the planner writes a short plan for you to approve.", calls: [] },
    ] } },
    { role: "builder", when: [/subtract/], answer: { files: mathFiles(), conclusion: "Added subtract(a, b) next to add, with a test." } },
  );
  // The first request: the note in the project, drafted by a tap and sent.
  const note = firstTasks.filter({ hasText: "subtract" });
  await (await note.count() > 0 ? note.first() : firstTasks.first()).click();
  const draft = await on.inputValue("[data-workspace-composer] textarea");
  if (draft.trim() === "") throw new Error("the tap drafted nothing");
  await on.fill("[data-workspace-composer] textarea", `${draft} File it as a task.`);
  const before = await on.locator("[data-workspace-chat] [data-message-id]").count();
  await on.click('[data-workspace-composer] button[type="submit"]');
  await until("the lead's reply to the first request", async () => (await on.locator("[data-workspace-chat] [data-message-id]").count()) >= before + 2, { timeoutMs: REAL_TURN_MS, everyMs: 2000 });
  const reply = on.locator("[data-workspace-chat] [data-message-id]").last();
  const card = reply.locator('[data-view="chat-card"][data-card-state="pending"]').first();
  await waitFor(card, "the task the lead proposes", { timeoutMs: 30_000, seen: async () => (await reply.innerText()).replace(/\s+/g, " ").slice(0, 400) });
  await card.locator("[data-card-confirm]").click();
  await until("the first task to be filed", async () => freshRows(install.db, "SELECT id, title FROM task").length > 0, { timeoutMs: 60_000 });
  const [task] = freshRows(install.db, "SELECT id, title FROM task ORDER BY rowid LIMIT 1");
  install.task = task;
  // Nothing was typed but the request: no password field was ever filled and no form submitted but Chat's.
  const signIns = freshRows(install.db, "SELECT actor, outcome FROM action_ledger WHERE source = 'sign-in'");
  if (!signIns.some(one => one.outcome === "one-time link") || signIns.some(one => one.outcome === "browser")) throw new Error(`sign-ins: ${JSON.stringify(signIns)}`);
  return { task: task.id, title: task.title };
});

await journey("onboarding", SCRIPTED, "The first task's timeline fills in as it moves, and after its first result the phone is offered", ["A fresh install with Claude Code signed in reaches a filed first task without a password or a form"], async () => {
  const install = fresh.claude, on = install.page;
  // The step it's on; "ready" once every step is done (none is current then).
  const stepNow = async () => on.evaluate(() => {
    const list = document.querySelector("[data-first-task-journey]");
    if (list === null) return null;
    return list.querySelector('[aria-current="step"]')?.getAttribute("data-step") ?? (list.querySelector('[data-step="ready"][data-state="done"]') ? "ready" : null);
  }).catch(() => null);
  await on.goto(`${install.base}/chat?task=${encodeURIComponent(install.task.id)}`);
  await waitFor(on.locator("[data-first-task-journey]").first(), "the first task's timeline", { timeoutMs: 30_000 });
  const shotAt = new Set();
  const capture = async step => { if (shotAt.has(step)) return; shotAt.add(step); await bothSizes(on, `3-task-${step}`); };
  await capture(await stepNow() ?? "plan");
  const [, secret] = readFileSync(savedLoginOf(install.state), "utf8").trim().split(" ");
  await until("the plan to be ready to approve", async () => (await stepNow()) === "approve" || freshRows(install.db, "SELECT state FROM task WHERE state IN ('failed','cancelled')").length > 0, { timeoutMs: 6 * 60_000, everyMs: 3000, seen: stepNow });
  if (await stepNow() !== "approve") throw new Error(`the first task stopped at ${await stepNow()}`);
  await capture("approve");
  // You approve: the saved password, from the file `up` printed the place of.
  const password = secret;
  await watchHydration(on);
  await on.goto(`${install.base}/t/${encodeURIComponent(install.task.id)}`);
  await untilHydrated(on);
  // The plan's own approval box / decision card: its button asks for the password in a popover when the
  // rules say so (and posts the form as a page navigation), or approves in place on one click.
  const approve = on.locator("form[data-task-approval]").first();
  await waitFor(approve, "the approval box");
  const approveBtn = approve.locator(".k-slots button.k-btn-primary:visible, button.k-btn-primary:visible").first();
  await waitFor(approveBtn, "the Approve button");
  const approvalMode = await approveBtn.getAttribute("data-approval-mode");
  const navigated = on.waitForNavigation({ timeout: 30_000 }).then(() => true, () => false);
  await approveBtn.click();
  if (approvalMode === "password") {
    const pop = on.getByRole("dialog", { name: "Confirm with your password" });
    await waitFor(pop, "the password popover");
    await pop.locator('input[name="token"]').fill(password);
    await pop.locator('button[type="submit"]').click();
    await navigated;
  } else {
    await until("the in-place approval to record", async () => freshRows(install.db, `SELECT approved_by FROM task_scope WHERE task_id = '${install.task.id.replace(/'/g, "''")}'`)[0]?.approved_by != null, { timeoutMs: 30_000, everyMs: 300 }).catch(() => undefined);
  }
  const said = (await on.locator(".problem, [role=alert]").allInnerTexts().catch(() => [])).join(" | ");
  await on.goto(`${install.base}/chat?task=${encodeURIComponent(install.task.id)}`);
  await until("the approval to take", async () => (await stepNow()) !== "approve", { timeoutMs: 30_000, seen: async () => `step ${await stepNow()}; the approval page said: ${said.slice(0, 300)}` });
  for (const step of ["build", "checks"]) {
    await until(`the first task to reach ${step}`, async () => { const now = await stepNow(); return now === step || ["checks", "ready"].includes(now); }, { timeoutMs: 6 * 60_000, everyMs: 1000, seen: stepNow });
    const now = await stepNow();
    if (now === step) await capture(step);
  }
  // The build's result: Ready, or held with its reason. Either way the timeline says where, never further than it is.
  await until("the first build's result", async () => freshRows(install.db, "SELECT 1 FROM task WHERE state = 'done'").length > 0, { timeoutMs: 6 * 60_000, everyMs: 2000, seen: stepNow });
  await on.reload();
  await until("the timeline to show the result", async () => {
    const now = await stepNow();
    if (now === "ready") return true;
    return now === "checks" && await on.locator('[data-first-task-journey] [data-step="checks"][data-state="stuck"]').count() > 0;
  }, { timeoutMs: 30_000, seen: stepNow });
  const ended = await stepNow();
  if (ended === "checks" && await on.locator('[data-first-task-journey] [data-step="checks"][data-state="stuck"]').count() === 0) throw new Error("a held result isn't marked at Checks");
  await bothSizes(on, `3-task-result-${ended}`);
  // After the first Ready result: one line in Chat points to the phone setup, which lives in Settings → Chat apps.
  await on.goto(`${install.base}/chat`);
  await waitFor(on.locator("[data-phone-notice]"), "the phone notice after the first Ready result", { timeoutMs: 30_000 });
  if (await on.locator("[data-phone-card]").count() !== 0) throw new Error("the phone card is still in Chat");
  // The phone setup lives in Settings → Chat apps and alerts: Telegram among the chat apps, and Phone access (Tailscale).
  await on.goto(`${install.base}/settings/alerts#chat-apps`);
  await waitFor(on.locator("#chat-apps"), "Chat apps in Settings", { timeoutMs: 30_000 });
  const apps = await on.locator("#chat-apps").innerText();
  // Phone access names Tailscale until this computer has a tailnet address, then gives that address.
  const reach = await on.locator("#phone [data-phone-tailnet]").innerText({ timeout: 5_000 }).catch(() => "");
  if (!/Telegram/.test(apps) || !/Tailscale|on your phone open/.test(reach)) throw new Error(`the phone setup in Settings: ${apps} | ${reach}`);
  await bothSizes(on, "4-phone");
  // The Workbench: the result's change beside the chat; a comment on one of its lines goes to the lead as the
  // conversation's next message, naming the file, the line and the run.
  const built = freshRows(install.db, `SELECT r.id AS id FROM run r JOIN task_ref t ON t.id = r.task_ref WHERE t.external_id = '${install.task.id.replace(/'/g, "''")}' AND r.role = 'builder' AND r.outcome IS NOT NULL ORDER BY r.id DESC LIMIT 1`)[0]?.id;
  if (built === undefined) throw new Error("the first task has no finished build to comment on");
  await on.goto(`${install.base}/chat?task=${encodeURIComponent(install.task.id)}&result=${built}&tab=changes`);
  const linePin = on.locator("[data-workspace-result] [data-diff-line] button.pick-line").first();
  await waitFor(linePin, "a line of the result's change", { timeoutMs: 30_000, state: "attached" });
  await bothSizes(on, "5-workbench");
  const path = await linePin.getAttribute("data-path"), line = await linePin.getAttribute("data-line");
  const before = await on.locator("[data-workspace-chat] [data-message-id]").count();
  // The lead's answer to the comment: a scripted world answers every turn it starts.
  // It reads, drafts a follow-up as a card to confirm, and shows the test it means (a code block): the whole thread.
  script({ role: "lead", when: [/Keep this, but name the edge case in a comment\./], answer: { delayMs: 4_000, steps: [
    { text: "Reading the line.", calls: [{ name: "get_capabilities" }] },
    { text: "Drafting the follow-up.", calls: [{ name: "propose_task", arguments: { repo: "r1", title: "Name the edge case in subtract", goal: "Add a comment above subtract(a, b) naming the negative-result edge case, with a test for it.",
      acceptance: [{ id: "c1", statement: "subtract(2, 5) returns -3, with a test", evidence: ["check"] }], planning: "auto" } }] },
    { text: "Here's the test I mean:\n\n```js\ntest('subtracts below zero', () => {\n  assert.equal(subtract(2, 5), -3);\n});\n```\n\nConfirm the card and the planner picks it up.", calls: [] },
  ] } });
  await linePin.click();
  const steer = on.locator(`[data-diff-steer][data-diff-line="${line}"]`);
  await waitFor(steer, "the comment form under that line");
  if (await on.locator("#comment-form textarea[name=note]:focus").count() !== 0) throw new Error("the pin opened the request form instead of the comment under the line");
  await steer.locator("textarea").fill("Keep this, but name the edge case in a comment.");
  await settle(on);
  await on.screenshot({ path: join(w.out, "onboarding-5-workbench-comment-1440.png") });
  // Sent from a phone, with Return, as a person would: the sheet holds the same row, and the cursor goes back to the pin.
  await on.setViewportSize({ width: 390, height: 844 });
  await settle(on);
  await steer.scrollIntoViewIfNeeded();
  if (await on.evaluate(() => document.documentElement.scrollWidth - window.innerWidth) > 1) throw new Error("the comment row scrolls the phone sideways");
  await on.screenshot({ path: join(w.out, "onboarding-5-workbench-comment-390.png") });
  await steer.locator("textarea").press("Enter");
  await waitFor(on.locator("[data-steer-sent]"), "the comment to say it went to the lead");
  if (!await on.evaluate(() => document.activeElement?.matches("button.pick-line") ?? false)) throw new Error("after sending, the cursor didn't go back to the line's pin");
  await on.setViewportSize({ width: 1440, height: 900 });
  await settle(on);
  // The thread shows it in parts: where (file, line, run), the quoted line, and the words.
  const steered = [`${path}:${line}`, `run #${built}`, "Keep this, but name the edge case in a comment."];
  await until("the comment in the chat as the next message", async () => {
    const texts = await on.locator('[data-workspace-chat] .lc-you[data-message-id] [data-steer-comment]').allInnerTexts();
    return (await on.locator("[data-workspace-chat] [data-message-id]").count()) > before && texts.some(text => steered.every(part => text.includes(part)));
  }, { timeoutMs: 30_000, everyMs: 500, seen: async () => (await on.locator('[data-workspace-chat] .lc-you[data-message-id]').allInnerTexts()).slice(-2).join(" | ").slice(0, 400) });
  const sentRows = freshRows(install.db, "SELECT id, text FROM lead_message WHERE role = 'operator' ORDER BY id DESC LIMIT 5");
  const comment = sentRows.find(one => String(one.text).startsWith(`On ${JSON.stringify(path)}:${line}`) && String(one.text).includes(`(run #${built})`));
  if (comment === undefined) throw new Error(`the lead wasn't sent the file, line and run: ${sentRows.map(one => String(one.text)).join(" | ").slice(0, 400)}`);
  // The thread itself, while the lead works (its steps) and once it has answered (its reply and a card to confirm).
  await on.goto(`${install.base}/chat?task=${encodeURIComponent(install.task.id)}`);
  // One live row at once; it names the work once a read comes back.
  await waitFor(on.locator("[data-live-reply] [data-live-row]"), "the lead's live row while it answers", { timeoutMs: 30_000 });
  await until("the lead's live row to name its work", async () => !/^(Thinking|Writing)?$/.test((await on.locator("[data-live-reply] [data-live-status]").allInnerTexts())[0] ?? "") || await on.locator("[data-live-reply] [data-work-row]").count() > 0, { timeoutMs: 30_000, everyMs: 200 });
  await bothSizes(on, "chat-thread-live");
  // The reply is the comment's own turn, answered, recorded under that turn and shown in the thread after the comment.
  const answered = await until("the lead's answer to the comment", async () => {
    const turn = freshRows(install.db, `SELECT m.turn AS turn FROM lead_message m JOIN mate_turn t ON t.id = m.turn WHERE m.id = ${comment.id} AND t.state = 'answered'`)[0]?.turn;
    return turn == null ? null : freshRows(install.db, `SELECT id FROM lead_message WHERE role = 'assistant' AND turn = ${turn} AND text <> '' ORDER BY id`).map(one => one.id);
  }, { timeoutMs: REAL_TURN_MS, everyMs: 1000 });
  if (answered.length === 0) throw new Error("the lead's turn for the comment ended with no reply");
  await waitFor(on.locator(`[data-workspace-chat] [data-message-id="${answered.at(-1)}"]`), "the lead's reply in the thread", { timeoutMs: 30_000 });
  const shown = await on.locator("[data-workspace-chat] [data-message-id]").evaluateAll(nodes => nodes.map(node => Number(node.getAttribute("data-message-id"))));
  if (!(shown.indexOf(comment.id) >= 0 && shown.indexOf(comment.id) < shown.indexOf(answered[0]))) throw new Error(`the reply isn't shown after the comment: ${JSON.stringify({ shown, comment: comment.id, answered })}`);
  // A scripted lead's reply carries a code block, so a scripted run sees it rendered as one (a real lead may not write one).
  if (w.scripted) await waitFor(on.locator(answered.map(id => `[data-workspace-chat] [data-message-id="${id}"] pre.chat-code`).join(", ")).first(), "the lead's reply with its code block", { timeoutMs: 30_000 });
  // What the lead does with the comment waits on you: a scripted lead drafts a card to confirm; a real one drafts a card
  // (a follow-up task, or changes to the result) or asks you first, as buttons under its reply.
  const waitsOnYou = w.scripted ? '[data-workspace-chat] [data-view="chat-card"][data-card-state="pending"] :is(.so-needs-you, .k-chip.needs)'
    : '[data-workspace-chat] [data-view="chat-card"][data-card-state="pending"] :is(.so-needs-you, .k-chip.needs), [data-workspace-chat] .so-owner-ask .so-owner-ask-options button';
  await waitFor(on.locator(waitsOnYou).first(), w.scripted ? "the card waiting on you" : "the card or question waiting on you", { timeoutMs: 30_000, seen: async () => {
    const turn = freshRows(install.db, `SELECT turn FROM lead_message WHERE id = ${comment.id}`)[0]?.turn;
    const drafted = freshRows(install.db, `SELECT kind, state FROM lead_proposal WHERE turn = ${turn ?? 0}`);
    const said = freshRows(install.db, `SELECT text FROM lead_message WHERE id IN (${answered.join(", ")})`).map(one => String(one.text)).join(" | ");
    return `drafted ${JSON.stringify(drafted)}; said ${JSON.stringify(said.slice(0, 600))}`;
  } });
  await bothSizes(on, "chat-thread");
  // On a phone the task opens as a sheet; put it away to show the thread itself.
  await on.setViewportSize({ width: 390, height: 844 });
  await settle(on);
  const backToChat = on.locator(".so-supporting-panel--detail .so-phone-back").first();
  if (await backToChat.isVisible()) await backToChat.click();
  await settle(on);
  if (await on.locator(".so-main-column[inert]").count() !== 0) throw new Error("the chat stays out of reach after the sheet is put away");
  await on.screenshot({ path: join(w.out, "onboarding-chat-thread-phone-chat-390.png") });
  await on.setViewportSize({ width: 1440, height: 900 });
  await settle(on);
  await on.goto(`${install.base}/chat?task=${encodeURIComponent(install.task.id)}&result=${built}&tab=changes`);
  await waitFor(on.locator("[data-workspace-result] [data-diff-line]").first(), "the result again", { timeoutMs: 30_000, state: "attached" });
  // On a phone the result is a sheet over the chat; the chat under it takes no taps or tab stops until it's put away.
  await on.setViewportSize({ width: 390, height: 844 });
  await settle(on);
  if (await on.locator(".so-main-column[inert]").count() !== 1) throw new Error("the chat under the phone's result sheet can still be reached");
  if (!await on.locator("[data-workspace-detail].so-supporting-panel--detail").isVisible()) throw new Error("the result sheet isn't showing on a phone");
  await on.setViewportSize({ width: 1440, height: 900 });
  await settle(on);
  if (await on.locator(".so-main-column[inert]").count() !== 0) throw new Error("the chat stays out of reach on a desk");
  return { result: ended };
});

await journey("onboarding", SCRIPTED, "With no agent signed in, Chat shows the exact install and sign-in command and turns the lead on by itself", [], async () => {
  if (realClaude === null) throw new Skip("needs Claude Code installed and signed in on this computer (to sign in partway through)");
  const install = fresh.none = await freshInstall("none", { claude: false });
  const context = await w.browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const on = await context.newPage();
  w.openPages.push(on);
  try {
    await on.goto(install.link);
    if (new URL(on.url()).pathname !== "/chat") throw new Error(`the link landed on ${on.url()}`);
    const command = process.platform === "win32" ? "npm install -g @anthropic-ai/claude-code; claude auth login" : "npm install -g @anthropic-ai/claude-code && claude auth login";
    await waitFor(on.locator("[data-sign-in-command] code", { hasText: command }), "the exact install and sign-in command", { timeoutMs: 30_000, seen: async () => (await on.locator("main").innerText()).slice(0, 400) });
    if (await on.locator('form[action="/chat/config"], input[type="password"]').count() > 0) throw new Error("Chat shows the setup form or asks for a password");
    await waitFor(on.locator("[data-first-run-recheck]"), "the note that it checks again on its own");
    await bothSizes(on, "5-no-agent");
    // The person runs the command in a terminal; nobody touches the page. It asks again on its own and the lead turns on.
    // It updates itself either way: a reload (its recheck), or the workspace drawing the new page in place (a live change).
    let loads = 0;
    on.on("load", () => { loads += 1; });
    await on.evaluate(() => { window.__redraws = 0; window.addEventListener("standing-orders:workspace-rendered", () => { window.__redraws += 1; }); });
    install.signIn();
    await waitFor(on.locator("[data-lead-line]"), "the lead to turn on by itself", { timeoutMs: 60_000, seen: async () => (await on.locator("main").innerText()).slice(0, 400) });
    if (loads === 0 && (await on.evaluate(() => window.__redraws ?? 0)) === 0) throw new Error("the page did not update itself");
    if (await on.locator("[data-workspace-composer] textarea").count() !== 1) throw new Error("no composer once the lead is on");
    await bothSizes(on, "6-no-agent-then-on");
  } finally { await context.close(); w.openPages.splice(w.openPages.indexOf(on), 1); }
});

await journey("onboarding", SCRIPTED, "Another address shows what it is, where Toolroll answers, and the exact command", [], async () => {
  const install = fresh.claude ?? fresh.none ?? await freshInstall("host", { claude: false });
  const other = await w.browser.browserType().launch(chromiumLaunchOptions({ args: [`--host-resolver-rules=MAP studio.lan 127.0.0.1`] }, { ephemeral: true }));
  try {
    for (const [colorScheme, width, height] of [["light", 1440, 900], ["dark", 390, 844], ["dark", 1440, 900], ["light", 390, 844]]) {
      const context = await other.newContext({ viewport: { width, height }, colorScheme, deviceScaleFactor: 1 });
      const on = await context.newPage();
      const answer = await on.goto(`http://studio.lan:${install.port}/chat`);
      if (answer.status() !== 421) throw new Error(`studio.lan answered ${answer.status()}`);
      const text = await on.locator("main").innerText();
      const command = `toolroll up --port ${install.port} --allow-host studio.lan:${install.port}`;
      if (!text.includes(`You opened it at studio.lan:${install.port}`) || !text.includes(command)) throw new Error(`the page says: ${text}`);
      const overflow = await on.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      if (overflow > 1) throw new Error(`the page scrolls sideways at ${width}`);
      await on.screenshot({ path: join(w.out, `onboarding-7-wrong-host-${colorScheme}-${width}.png`) });
      await context.close();
    }
    // localhost and 127.0.0.1 on the served port need nothing.
    for (const host of ["localhost", "127.0.0.1"]) {
      const answer = await fetch(`http://${host}:${install.port}/login`);
      if (answer.status !== 200) throw new Error(`${host} answered ${answer.status}`);
    }
  } finally {
    await other.close();
    // The last onboarding journey: every install stops here, the host one included, however the journeys went.
    for (const one of installs) await one.stop();
  }
});

// ------------------------------------------------------------------ easy start: a laptop install (local mode)

/**
 * A new laptop install, as bare `toolroll` makes one: `up --laptop` at a real terminal in an empty home folder, its
 * console a PROTECTED loopback install (isolated-env.mjs's `tailscale` stand-in hides this computer's tailnet names from it), so every change the browser makes also presents the browser's key. One owner, no password.
 */
const laptopRows = query => freshRows(fresh.laptop.db, query);
const laptopTask = id => laptopRows(`SELECT t.state, s.approved_by, s.goal FROM task t LEFT JOIN task_scope s ON s.task_id = t.id WHERE t.id = '${id}'`)[0] ?? null;
const laptopBuild = id => laptopRows(`SELECT r.id, r.outcome, r.reason, r.finished_at FROM run r JOIN task_ref t ON t.id = r.task_ref WHERE t.external_id = '${id}' AND r.role = 'builder' ORDER BY r.id DESC LIMIT 1`)[0] ?? null;
/** What the page says, for a failure message. */
const saysNow = async on => (await on.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 500);
// What the console's own inventory says of Claude Code and Codex (state, how, its words): a sign-in wait that times out
// says why the row isn't signed in, not only what the page shows.
const agentsSaid = async (on, base) => {
  const read = await (await on.request.get(`${base}/engine/agents`, { headers: { accept: "application/json" } }).catch(() => null))?.json().catch(() => null);
  const rows = (read?.agents ?? []).filter(one => one.id === "claude" || one.id === "codex");
  return rows.length === 0 ? "no inventory" : JSON.stringify(rows).slice(0, 1200);
};
// Welcome reads the last check. Ask the console to check again after an inconclusive startup.
async function waitForClaudeSignIn(on, install, label) {
  const ready = on.locator('[data-agent="claude"][data-state="signed-in"]');
  await until(label, async () => {
    if (await ready.count() === 1) return true;
    const check = await on.request.post(`${install.base}/engine/agents/check`, {
      form: { csrf: await csrfOf(on) },
      headers: await keyedHeaders(on, { accept: "application/json", origin: install.base }),
      maxRedirects: 0,
    });
    if (!check.ok()) throw new Error(`Check again returned HTTP ${check.status()}`);
    await on.reload();
    return await ready.count() === 1;
  }, { timeoutMs: 60_000, everyMs: 1000, seen: async () => `${await saysNow(on)} — the console says: ${await agentsSaid(on, install.base)}` });
}
/** `toolroll <argv>` typed at this install's own terminal (script's pseudo-terminal; nothing of this run above it, as
 * startUp does); resolves with what it printed once it has ended. */
async function atLaptopTerminal(install, argv, name, whileRunning = async () => {}) {
  const dir = join(install.root, `terminal-${name}`);
  mkdirSync(dir, { recursive: true });
  const pid = join(dir, "pid"), go = join(dir, "go"), log = join(dir, "out.log");
  const command = [process.execPath, ...w.signedIn, w.bin, ...argv, "--db", install.db].map(shellWord).join(" ");
  const inner = `echo $$ > ${shellWord(pid)}; while [ ! -e ${shellWord(go)} ]; do sleep 0.05; done; exec ${command}`;
  const shell = spawnOwned(`script for toolroll ${argv.join(" ")} (${name})`, "/bin/sh", ["-c", `cd ${shellWord(install.home)} && exec ${scriptCommand(inner)} < /dev/null > ${shellWord(log)} 2>&1 &`], { stdio: "ignore", env: install.env });
  install.groups.push(shell.pid);
  await new Promise(done => { if (shell.exitCode !== null) done(); else shell.once("exit", done); });
  const printed = () => existsSync(log) ? readFileSync(log, "utf8").replace(/\r/g, "") : "";
  await until(`toolroll ${argv.join(" ")} to start`, async () => existsSync(pid) && readFileSync(pid, "utf8").endsWith("\n"), { timeoutMs: 30_000, everyMs: 100 });
  const ran = Number(readFileSync(pid, "utf8"));
  install.groups.push(own(ran, `toolroll ${argv.join(" ")} (${name})`));
  writeFileSync(go, "");
  await whileRunning(printed);
  await until(`toolroll ${argv.join(" ")} to finish`, async () => !groupAlive(ran) && !groupAlive(shell.pid), { timeoutMs: 90_000, everyMs: 200, seen: printed });
  return printed();
}
/** Stop the laptop install's `up` (its drain) and start it again on the same port and database, as a restart would. */
async function restartLaptop(install) {
  await stopGroups(install.groups.splice(0));
  const ended = await startUp(install, { name: "laptop-again", env: install.env, log: install.log, opened: install.opened, upPid: join(install.root, "up.pid"), go: join(install.root, "up.go") });
  if (ended !== null) throw new Error(`toolroll up --laptop didn't start again: ${ended}`);
  install.link = openedLink(install);
}
/** Wait for a laptop task's build to end Ready (built, the task done). */
async function laptopReady(id, after = 0) {
  const run = await until(`${id} to be built`, async () => { const one = laptopBuild(id); return one?.finished_at && one.id > after ? one : null; }, { timeoutMs: 300_000, everyMs: 1000, seen: () => JSON.stringify(laptopBuild(id)) });
  if (run.outcome !== "built") throw new Error(`${id}'s build ended ${run.outcome} (${run.reason})`);
  await until(`${id} to be Ready`, async () => laptopTask(id)?.state === "done", { timeoutMs: 120_000, everyMs: 500, seen: () => JSON.stringify(laptopTask(id)) });
  await until(`${id}'s review to settle`, async () => laptopRows(`SELECT state FROM build_review WHERE run = ${run.id}`).every(one => one.state !== "pending"), { timeoutMs: 120_000, everyMs: 500 });
  return run;
}
async function waitForSampleProject(on) {
  await until("the project step done", async () => {
    const later = on.getByRole("link", { name: "Later", exact: true });
    if (await later.count()) {
      await Promise.all([on.waitForNavigation(), later.click()]);
      await waitFor(on.locator("[data-welcome]"), "Welcome after deferring appearance", { seen: () => saysNow(on) });
    }
    if (await on.locator('[data-step="project"][data-done="1"]').count() > 0) return true;
    await on.reload();
    return false;
  }, { timeoutMs: 90_000, everyMs: 1000, seen: () => saysNow(on) });
}

/** Where a laptop task's plan is: what was asked for, and how each planner attempt ended. */
const laptopPlanning = id => `plan ${laptopRows(`SELECT plan FROM task_ref WHERE external_id = '${id}'`)[0]?.plan ?? "missing"}; planner attempts: ${
  JSON.stringify(laptopRows(`SELECT r.outcome, r.reason, r.handoff FROM run r JOIN task_ref t ON t.id = r.task_ref WHERE t.external_id = '${id}' AND r.role = 'planner' ORDER BY r.id`))}`;
/** Approve a laptop task's plan on its page as the local owner: no password field, no password dialog. */
async function approveLocally(on, base, id) {
  await until(`${id}'s plan`, async () => laptopRows(`SELECT 1 FROM task_scope WHERE task_id = '${id}'`).length > 0 && laptopRows(`SELECT plan FROM task_ref WHERE external_id = '${id}'`)[0]?.plan === "drafted",
    { timeoutMs: 120_000, everyMs: 500, seen: () => laptopPlanning(id) });
  await watchHydration(on);
  await on.goto(`${base}/t/${encodeURIComponent(id)}`);
  await untilHydrated(on);
  const form = on.locator("form[data-task-approval]");
  await waitFor(form, "the plan's approval", { timeoutMs: 30_000, seen: () => saysNow(on) });
  const terms = (await form.innerText()).replace(/\s+/g, " ");
  if (await form.locator('input[type="password"]').count() > 0 || !terms.includes("No password needed on this computer.")) throw new Error(`approving attended work on this computer asks for a password: ${terms.slice(0, 600)}`);
  // One click, sent in place: the page stays where it is and says Approved.
  await on.evaluate(() => { window.__sameDocument = true; });
  await form.locator(".k-slots button.k-btn-primary:visible, button.k-btn-primary:visible").first().click();
  if (await on.getByRole("dialog", { name: "Confirm with your password" }).waitFor({ state: "visible", timeout: 2_000 }).then(() => true, () => false)) throw new Error("approving asked for a password");
  await until(`${id} to be approved`, async () => laptopTask(id)?.approved_by != null, { timeoutMs: 15_000, everyMs: 300, seen: () => saysNow(on) });
  if (!(await on.evaluate(() => window.__sameDocument === true).catch(() => false))) throw new Error(`approving ${id} on its page loaded a page: ${on.url()}`);
}
/** Approve a laptop task's plan from Work as the local owner: the plan is read in the panel beside the list, one press
 * sends the approval in place, and no password is asked anywhere. */
async function approveFromHome(on, base, id) {
  await until(`${id}'s plan`, async () => laptopRows(`SELECT 1 FROM task_scope WHERE task_id = '${id}'`).length > 0 && laptopRows(`SELECT plan FROM task_ref WHERE external_id = '${id}'`)[0]?.plan === "drafted",
    { timeoutMs: 120_000, everyMs: 500, seen: () => laptopPlanning(id) });
  await watchHydration(on);
  await on.goto(`${base}/`);
  await untilHydrated(on);
  const row = on.locator(`[data-work] [data-row="${id}"] .k-row-t`).first();
  await waitFor(row, `${id} on Work`, { timeoutMs: 30_000, seen: () => saysNow(on) });
  await row.click();
  // The button takes no press for a moment after the plan is drawn.
  const approve = on.locator("[data-home-approve]:not([aria-disabled])");
  await waitFor(approve, "Approve beside the plan on Home", { timeoutMs: 30_000, seen: () => saysNow(on) });
  if (await on.locator("[data-home-terms]").count() !== 1) throw new Error(`Home doesn't show the terms beside Approve: ${await saysNow(on)}`);
  const noPassword = async () => (await on.locator('[data-work] input[type="password"]').count()) === 0;
  if (!(await noPassword())) throw new Error("Home asks for a password");
  await on.evaluate(() => { window.__sameDocument = true; });
  const posts = [];
  const heard = request => { if (request.method() === "POST") posts.push(`${new URL(request.url()).pathname} ${request.headers()["x-toolroll-act"] ?? "-"}`); };
  on.on("request", heard);
  try {
    await approve.click();
    await until("Work to say Approved", async () => ((await on.locator("[data-work-said]").textContent().catch(() => null)) ?? "").trim().endsWith("Approved."), { timeoutMs: 15_000, everyMs: 200, seen: () => saysNow(on) });
    await until(`${id} to be approved`, async () => laptopTask(id)?.approved_by != null, { timeoutMs: 15_000, everyMs: 300, seen: () => saysNow(on) });
    if (!(await on.evaluate(() => window.__sameDocument === true).catch(() => false))) throw new Error(`approving ${id} from Home loaded a page: ${on.url()}`);
    const sent = posts.filter(one => one.includes("/approve"));
    if (sent.length !== 1 || sent[0] !== `/t/${encodeURIComponent(id)}/approve in-place`) throw new Error(`approving from Home posted: ${sent.join(", ") || "nothing"}`);
    if (!(await noPassword())) throw new Error("Home asks for a password after approving");
  } finally { on.off("request", heard); }
}
/** File a task from New task with these words; returns its id. */
/** Settings → Project → Turbo mode, switched on with the owner's password. */
async function turnOnTurbo(on, base, password) {
  await on.goto(`${base}/settings/project#turbo`);
  await untilHydrated(on);
  const settings = on.locator("#turbo");
  const mode = settings.getByRole("switch", { name: "Approve routine steps automatically" });
  await mode.click();
  const proof = on.locator("#turbo-mode-pop");
  await proof.locator('input[type="password"]').fill(password);
  await Promise.all([on.waitForEvent("load"), proof.locator("[data-k-sconfirm]").click()]);
  await untilHydrated(on);
  return { settings, mode };
}

async function fileLocally(on, base, words) {
  await on.goto(`${base}/tasks/new`);
  await waitFor(on.locator('form[action="/tasks/add"] textarea[name="title"]'), "New task", { timeoutMs: 15_000, seen: () => saysNow(on) });
  await on.fill('form[action="/tasks/add"] textarea[name="title"]', words);
  // New task answers in place: either the exact terms (Build / Plan it first) or, once filed, the task page.
  await on.click('form[action="/tasks/add"] button.k-send');
  await until("New task to answer", async () => taskIdAt(new URL(on.url())) !== null || await on.locator('form[action="/tasks/add"] button', { hasText: "Plan it first" }).count() > 0,
    { timeoutMs: 20_000, everyMs: 150 });
  // Small work shows its exact terms first; these journeys take the plan road.
  const plan = on.locator('form[action="/tasks/add"] button', { hasText: "Plan it first" });
  const id = await plan.count() > 0 ? await clickForId(on, "task", plan) : taskIdAt(new URL(on.url()));
  if (!id) throw new Error(`filing didn't open the task: ${on.url()} — ${await saysNow(on)}`);
  return decodeURIComponent(id);
}
/** The sample project's files after a build that rounds to whole cents. */
const roundedPriceFiles = (negative = false, named = false) => ({
  "src/price.js": ["/** The price after a percentage discount, in whole cents: priceWithDiscount(80, 25) is 60. */", "export function priceWithDiscount(price, percent) {",
    ...(negative ? [named ? "  if (percent < 0) throw new RangeError(`A discount can't be negative (got ${percent}%).`);" : "  if (percent < 0) throw new RangeError(\"A discount can't be negative.\");"] : []), "  return Math.round((price - (price * percent) / 100) * 100) / 100;", "}", ""].join("\n"),
  "test/price.test.js": ["import assert from \"node:assert/strict\";", "import { test } from \"node:test\";", "import { priceWithDiscount } from \"../src/price.js\";", "",
    "test(\"takes the discount off the price\", () => {", "  assert.equal(priceWithDiscount(80, 25), 60);", "});", "test(\"rounds to whole cents\", () => {", "  assert.equal(priceWithDiscount(9.99, 33), 6.69);", "});",
    ...(negative ? ["test(\"refuses a negative discount\", () => {", "  assert.throws(() => priceWithDiscount(10, -5), RangeError);", "});"] : []), ""].join("\n"),
});

await journey("easy-start", SCRIPTED, "A new laptop install opens signed in with no password: the welcome, the sample project, a starter approved with no password, Ready, Complete", [], async () => {
  if (realClaude === null) throw new Skip("needs the claude command (scripted in this run) on the PATH");
  const install = fresh.laptop = await freshInstall("laptop", { claude: true, laptop: true });
  // No password and no login file anywhere.
  if (existsSync(savedLoginOf(install.state))) throw new Error("a laptop install saved a login file");
  if (/Your password|up-login\.txt|\/login\/once\//.test(install.terminal())) throw new Error(`the terminal shows a password, a login file or a sign-in link: ${install.terminal().slice(-400)}`);
  if (/too long for a socket/.test(install.terminal())) throw new Error(`the console's socket couldn't be made: ${install.terminal().slice(-300)}`);
  const context = await w.browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const on = await context.newPage();
  install.page = on;
  w.openPages.push(on);
  on.on("pageerror", error => { if (!SKIPPED_FADE.test(String(error))) w.problems.push(`laptop install on ${on.url()}: ${String(error)}`); });
  const visited = [];
  on.on("framenavigated", frame => { if (frame === on.mainFrame()) visited.push(new URL(frame.url()).pathname); });
  await on.goto(install.link);
  if (visited.includes("/login") || new URL(on.url()).pathname === "/login") throw new Error(`a sign-in page came up: ${visited.join(" → ")}`);
  const sessions = laptopRows("SELECT authority, local_generation FROM web_session");
  if (sessions.length !== 1 || sessions[0].authority !== "local-owner") throw new Error(`sessions: ${JSON.stringify(sessions)}`);
  // The browser's key: handed over once, in this origin's own storage (never in a page).
  const key = await on.evaluate(() => localStorage.getItem("toolroll.key"));
  if (!/"key":"[0-9a-f]{64}"/.test(key ?? "")) throw new Error(`no browser key was stored: ${key}`);
  const html = await (await on.request.get(`${install.base}/welcome`)).text();
  if (html.includes(JSON.parse(key).key)) throw new Error("a page shows the browser key");

  // 1. Agent: Claude Code, signed in; "Use this one" if it isn't the one in use yet.
  await on.goto(`${install.base}/welcome`);
  await waitFor(on.locator("[data-welcome]"), "the welcome", { timeoutMs: 30_000, seen: () => saysNow(on) });
  await waitForClaudeSignIn(on, install, "Claude Code's sign-in check");
  await bothSizes(on, "1-welcome", "easy-start");
  const use = on.locator('[data-agent="claude"] button', { hasText: "Use this one" });
  if (await use.count() > 0) await Promise.all([on.waitForNavigation(), use.click()]);
  await waitFor(on.locator('[data-step="agent"][data-done="1"]'), "the agent step done", { timeoutMs: 30_000, seen: () => saysNow(on) });
  // 2. Project: the sample.
  await Promise.all([on.waitForNavigation(), on.locator('form[action="/welcome/sample"] button').click()]);
  // Added at once; the builder `up` runs takes it on within a moment (no "Start taking work" for a person to press).
  const addedAt = Date.now();
  await waitForSampleProject(on);
  w.say(`the sample project was taking work ${Math.round((Date.now() - addedAt) / 1000)} s after it was added`);
  if (laptopRows("SELECT action, detail FROM action_ledger WHERE action LIKE '%project%' OR action LIKE '%repo%'").length === 0) w.say("note: no ledger line names the project added");
  // Choosing the agent (the first start's own choice, or "Use this one") started the models on its default preset:
  // the first task plans and is approved with no password and nothing set from outside.
  const models = laptopRows("SELECT phase, provider, model FROM phase_config WHERE scope = 'installation' ORDER BY phase");
  if (!models.some(one => one.phase === "build" && one.provider === "claude") || !models.some(one => one.phase === "plan")) throw new Error(`the agent chosen started no models: ${JSON.stringify(models)}`);
  // 3. First task: a starter, drafted into New task and sent.
  // Briefs carry the sample's README (which lists every starter), so each answer matches its own task's exact words.
  script({ role: "builder", when: [/Round priceWithDiscount's result to whole cents/], unless: [/every price is rounded/, /a clear error, and test it/], answer: { files: roundedPriceFiles(), conclusion: "priceWithDiscount now rounds to whole cents, with a test." } });
  const starter = on.locator("[data-starters] a", { hasText: "Round prices to whole cents" });
  await waitFor(starter, "the sample's starters", { timeoutMs: 15_000, seen: () => saysNow(on) });
  await bothSizes(on, "2-welcome-starters", "easy-start");
  await Promise.all([on.waitForNavigation(), starter.click()]);
  const drafted = await on.inputValue('form[action="/tasks/add"] textarea[name="title"]');
  if (!/whole cents/.test(drafted)) throw new Error(`the starter drafted: ${drafted}`);
  // New task keeps the draft until the console answers, then shows the exact terms in place (no full page load).
  await on.click('form[action="/tasks/add"] button.k-send');
  // A small task: its exact terms, and Build is the yes, with no password on this computer.
  const buildForm = on.locator("form#fast-build");
  await waitFor(buildForm, "the exact terms and Build", { timeoutMs: 15_000, seen: () => saysNow(on) });
  await bothSizes(on, "2b-fast-terms", "easy-start");
  const id = decodeURIComponent(await clickForId(on, "task", buildForm.locator("button")));
  if (id === "") throw new Error(`Build didn't open the task: ${on.url()} — ${await saysNow(on)}`);
  install.task = id;
  await until(`${id} to be approved`, async () => laptopTask(id)?.approved_by != null, { timeoutMs: 15_000, everyMs: 300, seen: () => saysNow(on) });
  await bothSizes(on, "3-approved", "easy-start");
  const proof = laptopRows(`SELECT detail FROM action_ledger WHERE task_id = '${id}' AND action LIKE '%approv%' ORDER BY rowid DESC LIMIT 1`)[0];
  // Ready, then Complete.
  const run = await laptopReady(id);
  // The result leads the task page (one-workspace plan S1, outcome first): its decision is right there.
  await watchHydration(on);
  await on.goto(`${install.base}/t/${encodeURIComponent(id)}`);
  await untilHydrated(on);
  await waitFor(on.locator(`form[action="/t/${id}/complete"] button[data-accept-result]`).first(), "the completion on the result", { timeoutMs: 30_000, seen: () => saysNow(on) });
  // How it was approved, in its own words (never "password typed"): the Approval row says it when opened, in the
  // steps folded under "Plan and steps".
  const steps = on.locator("[data-task-steps] details").first();
  if (await steps.count() > 0 && (await steps.getAttribute("open")) === null) await on.locator("[data-task-steps] summary").first().click();
  await on.locator('[data-step-row="approve"] button.k-steprow-head').click();
  const approvedLine = (await on.locator('[data-step-row="approve"]').first().innerText()).replace(/\s+/g, " ");
  if (!/on this computer, no password/.test(approvedLine)) throw new Error(`the approval reads: ${approvedLine.slice(0, 300)}`);
  await bothSizes(on, "4-ready", "easy-start");
  // The sample came with its own check (its one test): the result says the checks passed. A fast start's one requirement
  // is yours to check, and the scripted builder reports none, so accepting takes a reason here.
  const checksLine = ((await on.locator('[data-step-row="checks"]').first().textContent()) ?? "").replace(/\s+/g, " ");
  if (!/Project checks ?Passed/.test(checksLine)) throw new Error(`the sample's checks didn't read passed: ${checksLine.slice(0, 300)}`);
  for (const looks of await on.locator("[data-check-item] button[data-looks-right]").all()) await looks.click();
  const completion = await theCompletion(on, id, "the fast start's result");
  const reason = completion.form.locator('input[name="note"]');
  if (await reason.count() > 0) await reason.fill("I read the diff and the test passes.");
  await Promise.all([on.waitForNavigation(), completion.button.click()]);
  await until("the task to read complete", async () => (await on.locator('[data-task-status][data-work-status="assignment-complete"]').count()) > 0, { timeoutMs: 15_000, everyMs: 500, seen: () => saysNow(on) });
  await bothSizes(on, "5-complete", "easy-start");
  return { task: id, run: run.id, approval: proof?.detail ?? null };
});

await journey("easy-start", SCRIPTED, "After a restart an open tab says how to reconnect; the local owner runs `toolroll open` and carries on", ["A new laptop install opens signed in with no password: the welcome, the sample project, a starter approved with no password, Ready, Complete"], async () => {
  const install = fresh.laptop, on = install.page;
  await restartLaptop(install);
  // A page read still works; the workspace says what to run.
  await on.goto(`${install.base}/chat`);
  const notice = on.locator('[data-reconnect="command"]');
  await waitFor(notice, "the reconnect notice", { timeoutMs: 30_000, seen: () => saysNow(on) });
  const said = await notice.innerText();
  if (!/Toolroll restarted\. Run toolroll --web to reconnect\./.test(said.replace(/\s+/g, " "))) throw new Error(`the notice says: ${said}`);
  await bothSizes(on, "6-restarted", "easy-start");
  // A change is refused with the same words, and nothing is filed.
  const before = laptopRows("SELECT COUNT(*) AS n FROM task")[0].n;
  await on.goto(`${install.base}/tasks/new`);
  await on.fill('form[action="/tasks/add"] textarea[name="title"]', "Refuse a negative discount with a clear error, and test it.");
  // New task answers in place (the draft stays): wait for the POST's answer and the refusal shown with it.
  const [answer] = await Promise.all([
    on.waitForResponse(response => new URL(response.url()).pathname === "/tasks/add" && response.request().method() === "POST"),
    on.click('form[action="/tasks/add"] button.k-send'),
  ]);
  if (answer?.status() !== 409) throw new Error(`a change after the restart answered ${answer?.status()}: ${await saysNow(on)}`);
  // The notice above the page says "Toolroll restarted." too, so wait for the refusal's own words.
  await until("the in-place refusal", async () => /Toolroll restarted — run/.test(await saysNow(on)), { timeoutMs: 10_000, everyMs: 150 });
  if (!(await on.inputValue('form[action="/tasks/add"] textarea[name="title"]')).includes("negative discount")) throw new Error("the refused draft was not kept");
  if (!(await saysNow(on)).includes("Toolroll restarted — run `toolroll --web` to reconnect.") && !(await saysNow(on)).includes("Toolroll restarted — run toolroll --web to reconnect.")) throw new Error(`the refusal says: ${await saysNow(on)}`);
  if (laptopRows("SELECT COUNT(*) AS n FROM task")[0].n !== before) throw new Error("a task was filed after the restart without reconnecting");
  await bothSizes(on, "7-restarted-refused", "easy-start");
  // `toolroll open --web` at this computer's terminal: a fresh one-time link, opened in the browser.
  // It waits for the browser to use the link (eight k1), so the browser goes there while it runs.
  const linkBefore = install.link;
  let link = null;
  const printed = await atLaptopTerminal(install, ["open", "--web"], "open", async soFar => {
    link = await until("toolroll open to open the browser", async () => { const now = openedLink(install); return now !== null && now !== linkBefore ? now : null; }, { timeoutMs: 60_000, everyMs: 200, seen: soFar });
    if (!link.startsWith(install.base)) throw new Error(`toolroll open opened ${link}: ${soFar().slice(-300)}`);
    await on.goto(link);
  });
  if (printed.includes("/login/once/")) throw new Error("toolroll open printed the sign-in link");
  const id = await fileLocally(on, install.base, "Refuse a negative discount with a clear error, and test it.");
  install.second = id;
  return { reconnected: true, task: id };
});

await journey("easy-start", SCRIPTED, "A revision with long words, then a build that fails: each says what happened, on desktop and phone", ["After a restart an open tab says how to reconnect; the local owner runs `toolroll open` and carries on"], async () => {
  const install = fresh.laptop, on = install.page;
  // The second task (filed after reconnecting): built, then sent back with a long note.
  script(
    { role: "builder", when: [/every price is rounded/], answer: { files: roundedPriceFiles(true, true), conclusion: "The error message now names the discount that was refused; the README says so too." } },
    { role: "builder", when: [/a clear error, and test it/], unless: [/every price is rounded/], answer: { files: roundedPriceFiles(true), conclusion: "priceWithDiscount refuses a negative discount with a RangeError, with a test." } },
  );
  const id = install.second;
  if (laptopTask(id)?.approved_by == null) await approveLocally(on, install.base, id);
  const first = await laptopReady(id);
  const note = "Please make the error message name the discount that was refused, so a person reading a log knows what went wrong, " +
    "and say in the README that every price is rounded to whole cents after the discount is taken off. " + "Keep the existing tests exactly as they are. ".repeat(6);
  await on.goto(`${install.base}/t/${encodeURIComponent(id)}?tab=result&run=${first.id}`);
  await on.locator('a[href="#request-changes"]').first().click();
  const box = on.locator('#comment-form textarea[name="note"]');
  await waitFor(box, "the revision note", { timeoutMs: 15_000, seen: () => saysNow(on) });
  await box.fill(note);
  const revision = await sendBackRevision(on, id);
  if (!revision || revision === id) throw new Error(`no revision was made: ${on.url()} — ${await saysNow(on)}`);
  await approveLocally(on, install.base, revision);
  await on.goto(`${install.base}/t/${encodeURIComponent(revision)}`);
  await bothSizes(on, "12-revision-long", "easy-start");
  await laptopReady(revision);
  // A build that fails: a long title, and the failure said plainly.
  script({ role: "builder", when: [/currency symbol/], answer: { fail: "The agent stopped: it couldn't run the project's tests." } });
  // The box stops at a title's 200 characters (so nothing typed is lost): a long title, within it, files whole.
  const longTitle = "Format prices with a currency symbol everywhere they are shown, including the README's examples and every test name that mentions an amount, without changing what any function returns";
  await on.goto(`${install.base}/tasks/new`);
  const cap = await on.locator('form[action="/tasks/add"] textarea[name="title"]').getAttribute("maxlength");
  if (cap !== "200") throw new Error(`the New task box takes up to ${cap} characters, not a title's 200`);
  const failing = await fileLocally(on, install.base, longTitle);
  await approveFromHome(on, install.base, failing);
  await until(`${failing}'s build to fail`, async () => { const run = laptopBuild(failing); return run?.finished_at && run.outcome !== "built" ? run : null; }, { timeoutMs: 300_000, everyMs: 1000, seen: () => JSON.stringify(laptopBuild(failing)) });
  await on.goto(`${install.base}/t/${encodeURIComponent(failing)}`);
  await waitFor(on.locator("[data-task-status]").first(), "the failed task's status", { timeoutMs: 30_000, seen: () => saysNow(on) });
  const status = (await on.locator("[data-task-status]").first().innerText()).replace(/\s+/g, " ");
  // The worker tries a failed build again after a pause: the status says when, once, in words (never a raw stamp).
  if (!/fail|stopped|couldn.t|didn.t|tries again/i.test(status)) throw new Error(`the failed task's status says: ${status.slice(0, 300)}`);
  if (/tries again/.test(status) && !status.startsWith('Waiting')) throw new Error(`a retry's heading doesn't say so: ${status.slice(0, 300)}`);
  if (/Waiting\s+Waiting/.test(status) || /\d{4}-\d\d-\d\dT\d\d:/.test(status)) throw new Error(`the failed task's status repeats itself or shows a raw time: ${status.slice(0, 300)}`);
  // Its long title is filed whole: every word the person typed.
  const titled = laptopRows(`SELECT title FROM task WHERE id = '${failing}'`)[0]?.title ?? "";
  if (titled !== longTitle) throw new Error(`the long title reads: ${titled}`);
  await bothSizes(on, "13-failed", "easy-start");
  // A build this computer stops: the agent says what is broken in its one result file. A person reads that, and it isn't
  // tried again on its own, where any other failure waits a minute and starts over.
  script({ role: "builder", when: [/exchange rates/], answer: { status: "blocked", conclusion: "The rates could not be fetched, so nothing was changed.",
    harnessProblems: [{ kind: "tool-failure", summary: "The rates service refused every connection", target: "rates.example" }] } });
  const blocked = await fileLocally(on, install.base, "Show prices in the reader's currency from today's exchange rates");
  await approveFromHome(on, install.base, blocked);
  await until(`${blocked}'s build to stop`, async () => laptopBuild(blocked)?.finished_at ? true : null, { timeoutMs: 300_000, everyMs: 1000, seen: () => JSON.stringify(laptopBuild(blocked)) });
  const holds = laptopRows(`SELECT owner_kind, until FROM hold WHERE task_ref = (SELECT id FROM task_ref WHERE external_id = '${blocked}')`);
  if (laptopBuild(blocked).reason !== "environment-blocked" || holds.length !== 1 || holds[0].owner_kind !== "incident" || holds[0].until !== null) throw new Error(`a blocked build ended as ${JSON.stringify(laptopBuild(blocked))}, held by ${JSON.stringify(holds)}`);
  await on.goto(`${install.base}/t/${encodeURIComponent(blocked)}`);
  await waitFor(on.getByText(/The rates service refused every connection/).first(), "what the agent reported", { timeoutMs: 30_000, seen: () => saysNow(on) });
  await waitFor(on.getByText(/on this computer or in the project.s setup stopped it/).first(), "Toolroll's own words for it", { timeoutMs: 5_000, seen: () => saysNow(on) });
  await bothSizes(on, "14-blocked", "easy-start");
  return { revision, failed: failing, blocked, status: status.slice(0, 160) };
});

await journey("easy-start", SCRIPTED, "A refused act offers Set a password; setting it signs in fully and goes back to the act", ["A new laptop install opens signed in with no password: the welcome, the sample project, a starter approved with no password, Ready, Complete"], async () => {
  const install = fresh.laptop, on = install.page;
  try {
    if (laptopRows("SELECT COUNT(*) AS n FROM web_session WHERE authority = 'local-owner'")[0].n === 0) await on.goto(install.link);
    // Workflows: making one is more than attended work on a task, which a local owner can't do.
    const flowsBefore = laptopRows("SELECT COUNT(*) AS n FROM flow")[0].n;
    await on.goto(`${install.base}/flows`);
    await waitFor(on.locator("[data-workflow-picker] .wf-row").first(), "the workflow templates", { timeoutMs: 15_000, seen: () => saysNow(on) });
    // The act itself, posted as the page would: refused with the same words, and nothing made.
    const act = await on.request.post(`${install.base}/flows/example`, { form: { csrf: await csrfOf(on) }, headers: await keyedHeaders(on, { origin: install.base }), maxRedirects: 0 });
    const words = await act.text();
    if (act.status() !== 403 || !words.includes("Set a password to do this.")) throw new Error(`the refusal: ${act.status()} ${words.slice(0, 300)}`);
    const refused = await saysNow(on);
    if (!refused.includes("Set a password to do this.")) throw new Error(`Workflows says: ${refused}`);
    if (laptopRows("SELECT COUNT(*) AS n FROM flow")[0].n !== flowsBefore) throw new Error("a refused act made a flow");
    const setLink = on.locator('a[href^="/password/set"]', { hasText: "Set a password" }).first();
    await waitFor(setLink, "Set a password", { timeoutMs: 10_000 });
    const href = await setLink.getAttribute("href");
    // A refused form's way on: set a password, then back to the page the form belongs to (built from the refused request).
    if (href !== "/password/set?next=%2Fflows") throw new Error(`Set a password leads to ${href}`);
    await bothSizes(on, "8-refused", "easy-start");
    await Promise.all([on.waitForNavigation(), setLink.click()]);
    await waitFor(on.locator('form[action="/password/set"]'), "the Set a password page", { timeoutMs: 15_000, seen: () => saysNow(on) });
    await bothSizes(on, "9-set-password", "easy-start");
    const password = "a long laptop password";
    // Typed differently the second time: said plainly, nothing set.
    await on.fill('form[action="/password/set"] input[name="password"]', password);
    await on.fill('form[action="/password/set"] input[name="again"]', `${password}!`);
    await Promise.all([on.waitForNavigation(), on.locator('form[action="/password/set"] button[type="submit"]').click()]);
    if (!/don.t match/.test(await saysNow(on))) throw new Error(`two different passwords: ${await saysNow(on)}`);
    if (laptopRows("SELECT password_set FROM approver")[0]?.password_set !== 0) throw new Error("a mismatched password was set");
    await bothSizes(on, "10-set-password-mismatch", "easy-start");
    await on.fill('form[action="/password/set"] input[name="password"]', password);
    await on.fill('form[action="/password/set"] input[name="again"]', password);
    await Promise.all([
      on.waitForURL(url => url.origin === install.base && url.pathname === "/flows", { timeout: 15_000 }),
      on.locator('form[action="/password/set"] button[type="submit"]').click(),
    ]);
    const sessions = laptopRows("SELECT authority FROM web_session");
    if (sessions.length !== 1 || sessions[0].authority !== "full") throw new Error(`after setting it, sessions are ${JSON.stringify(sessions)}`);
    if (laptopRows("SELECT password_set FROM approver")[0]?.password_set !== 1) throw new Error("the password wasn't recorded as set");
    // The act, again: now it goes through, as a full session with this browser's fresh key.
    const picker = on.locator("[data-workflow-picker]"), search = await picker.locator(".wf-search").boundingBox();
    // The list keeps the page's margins: it touches neither the sidebar nor the window's edge.
    if (search === null || search.x < 208 + 16 || search.x + search.width > on.viewportSize().width - 16) throw new Error(`the list runs to the edge: ${JSON.stringify(search)}`);
    // A template opens on its steps, with its name there to change; Create workflow makes it and opens it.
    await picker.locator(".wf-row", { hasText: "Coding workflow" }).first().click();
    const editor = on.locator("[data-workflow-editor]");
    await waitFor(editor.locator("[data-edit-step]").first(), "the template's steps", { timeoutMs: 15_000, seen: () => saysNow(on) });
    await editor.getByLabel("Workflow name").fill("Shop replies");
    if (laptopRows("SELECT COUNT(*) AS n FROM flow")[0].n !== flowsBefore) throw new Error("opening a template made a flow");
    await editor.getByRole("button", { name: "Create workflow", exact: true }).click();
    await until("the new workflow's page", async () => /^\/flows\/\d+$/.test(new URL(on.url()).pathname), { timeoutMs: 15_000, everyMs: 200, seen: () => on.url() });
    await waitFor(on.getByRole("heading", { name: "Shop replies" }).first(), "the new workflow by its name", { timeoutMs: 15_000, seen: () => saysNow(on) });
    const made = laptopRows("SELECT id, name FROM flow ORDER BY id DESC LIMIT 1")[0];
    if (laptopRows("SELECT COUNT(*) AS n FROM flow")[0].n !== flowsBefore + 1 || made.name !== "Shop replies" || !on.url().endsWith("/flows/" + made.id)) throw new Error(`no flow was made after setting a password: ${JSON.stringify(made)} at ${on.url()}`);
    await bothSizes(on, "11-act-done", "easy-start");
    return { password: "set", flow: new URL(on.url()).pathname };
  } finally {
    // The last easy-start journey: the laptop install stops here, however the journeys went.
    await install.stop();
  }
});

// ------------------------------------------------------------------ Direct Chat pickers (docs/every-agent-plan.md, steps 1 and 7)

/** A model name long enough to test the picker's layout on a phone (Toolroll keeps 80 characters of one): Codex lists it from its own model cache. */
const LONG_MODEL = "GPT-6.2 Sol Extended Context Research Preview for Long-Running Agentic Sessions";
const LONG_SLUG = "gpt-6.2-sol-extended-context-research-preview-2026-11-30";
const scriptedCodex = (() => { try { return execFileSync("/bin/sh", ["-c", "command -v codex"], { encoding: "utf8" }).trim() || null; } catch { return null; } })();
/**
 * This computer's agents for the picker journey, each a run-owned stand-in: Claude Code and Codex (the scripted ones,
 * signed in); OpenCode (installed and signed in, never checked here); Qwen Code and Pi (installed, not signed in). The
 * Antigravity CLI that Gemini chats run on, and every other agent, aren't installed, and OpenRouter has no key. The
 * installed-only stand-ins refuse to run: nothing in this journey may start them.
 */
function pickerAgents({ bin, home }) {
  const user = JSON.stringify(process.env.USER ?? "");
  // The scripted stand-ins run on this run's node, inside a Direct Chat turn's fence (its output reaches the turn's log
  // through the turn's own pipes: chat-turn.ts). The fence's stand-in can't write the world's journal: its line rides
  // the turn's own output instead (the journey reads the scripted answer in the chat).
  for (const [name, target] of [["claude", realClaude], ["codex", scriptedCodex]]) {
    writeFileSync(join(bin, name), `#!/bin/sh\nHOME=${JSON.stringify(homedir())} USER=${user} LOGNAME=${user} TOOLROLL_SCRIPTED_UNJOURNALED="a Direct Chat turn's fence" exec ${JSON.stringify(target)} "$@"\n`);
    chmodSync(join(bin, name), 0o755);
  }
  for (const name of ["opencode", "qwen", "pi"]) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name}: a stand-in in the picker journey, never run" >&2\nexit 1\n`);
    chmodSync(join(bin, name), 0o755);
  }
  mkdirSync(join(home, ".local", "share", "opencode"), { recursive: true });
  writeFileSync(join(home, ".local", "share", "opencode", "auth.json"), "{\"journey\":\"stand-in\"}\n");
  mkdirSync(join(home, ".codex"), { recursive: true });
  writeFileSync(join(home, ".codex", "models_cache.json"), JSON.stringify({ models: [
    { slug: "gpt-6.2-sol", display_name: "GPT-6.2 Sol", supported_reasoning_levels: ["low", "medium", "high"], default_reasoning_level: "high", context_window: 500_000 },
    { slug: LONG_SLUG, display_name: LONG_MODEL, supported_reasoning_levels: ["low", "medium", "high"], default_reasoning_level: "medium", context_window: 1_000_000 },
  ] }, null, 2));
}
/** What a picker should mark each agent this computer has (pickerAgents): null when it's ready. */
const PICKER_MARKS = { claude: null, codex: null, openrouter: "add a key", gemini: "not installed", pi: "sign in", opencode: "check it first", qwen: "sign in" };

await journey("direct-chat", SCRIPTED, "Direct Chat's pickers on a laptop install, desktop and phone, light and dark: every chat agent once with a plain mark and its fix, Gemini once, long model names, a chat started with a ready agent, and a refused model said plainly", [], async () => {
  if (realClaude === null || scriptedCodex === null) throw new Skip("needs the scripted claude and codex on the PATH");
  const install = fresh.pickers = await freshInstall("pickers", { claude: false, laptop: true, agents: pickerAgents });
  try {
    const rowsOf = query => freshRows(install.db, query);
    const context = await w.browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    const on = await context.newPage();
    w.openPages.push(on);
    on.on("pageerror", error => { if (!SKIPPED_FADE.test(String(error))) w.problems.push(`picker install on ${on.url()}: ${String(error)}`); });
    await on.goto(install.link);
    // The first start: Claude Code (signed in) and the sample project, as the welcome offers them.
    await on.goto(`${install.base}/welcome`);
    await waitFor(on.locator("[data-welcome]"), "the welcome", { timeoutMs: 30_000, seen: () => saysNow(on) });
    // Welcome only reads the last check. After an inconclusive startup the next background
    // check can be two minutes away. A laptop owner can use the Agents screen’s Check again.
    await until("Claude Code and Codex signed in", async () => {
      const ready = on.locator('[data-agent="claude"][data-state="signed-in"], [data-agent="codex"][data-state="signed-in"]');
      if (await ready.count() === 2) return true;
      const check = await on.request.post(`${install.base}/engine/agents/check`, {
        form: { csrf: await csrfOf(on) },
        headers: await keyedHeaders(on, { accept: "application/json", origin: install.base }),
        maxRedirects: 0,
      });
      if (!check.ok()) throw new Error(`Check again returned HTTP ${check.status()}`);
      await on.reload();
      return await ready.count() === 2;
    }, { timeoutMs: 60_000, everyMs: 1000, seen: () => saysNow(on) });
    const use = on.locator('[data-agent="claude"] button', { hasText: "Use this one" });
    if (await use.count() > 0) await Promise.all([on.waitForNavigation(), use.click()]);
    await Promise.all([on.waitForNavigation(), on.locator('form[action="/welcome/sample"] button').click()]);
    await waitForSampleProject(on);

    // The inventory every picker reads: each agent Toolroll can chat with, ready or marked with why not and the fix.
    const inventory = await until("the agent inventory with every agent checked", async () => {
      const read = await (await on.request.get(`${install.base}/engine/agents`, { headers: { accept: "application/json" } })).json().catch(() => null);
      const chat = read?.agents?.filter(one => one.chat?.supported) ?? [];
      return Object.entries(PICKER_MARKS).every(([id, mark]) => chat.some(one => one.id === id && one.chat.mark === mark && one.chat.ready === (mark === null))) ? chat : null;
    }, { timeoutMs: 60_000, everyMs: 1000 });
    const expected = inventory.map(one => one.id);

    await on.goto(`${install.base}/direct-chats`);
    const agentsOffered = on.locator("[data-direct-chat-agent]");
    await waitFor(on.locator("#dc-agent-select"), "the new chat's agent picker", { timeoutMs: 30_000, seen: () => saysNow(on) });
    const shown = await agentsOffered.evaluateAll(all => all.map(one => ({ id: one.getAttribute("data-direct-chat-agent"), ready: one.getAttribute("data-direct-chat-agent-ready"), text: (one.textContent ?? "").replace(/\s+/g, " ").trim() })));
    /** Choose an agent in the picker. */
    const pick = id => on.selectOption("#dc-agent-select", id);
    const selected = await on.inputValue("#dc-agent-select");
    const [setup] = await Promise.all([on.context().waitForEvent("page"), pick("add-provider")]);
    await setup.waitForURL(/\/settings\/agents#providers$/);
    await setup.waitForSelector("#providers");
    await setup.close();
    if (await on.inputValue("#dc-agent-select") !== selected) throw new Error("Opening provider setup changed the selected agent.");
    // Every chat agent once, in the inventory's order; no other.
    if (JSON.stringify(shown.map(one => one.id)) !== JSON.stringify(expected)) throw new Error(`the picker offers ${shown.map(one => one.id).join(", ")}; the inventory has ${expected.join(", ")}`);
    for (const agent of inventory) {
      const tab = shown.find(one => one.id === agent.id);
      if ((tab.ready === "yes") !== agent.chat.ready) throw new Error(`${agent.id} reads ${tab.ready === "yes" ? "ready" : "not ready"} in the picker, ${agent.chat.ready ? "ready" : "not ready"} in the inventory`);
      if (!agent.chat.ready && !tab.text.includes(agent.chat.mark)) throw new Error(`${agent.id} isn't marked "${agent.chat.mark}": ${tab.text}`);
      if (agent.chat.ready && /\(/.test(tab.text)) throw new Error(`${agent.id} is ready but marked: ${tab.text}`);
    }
    // One Gemini, named Gemini: never the ACP agent or the CLI it runs on.
    const geminis = shown.filter(one => /gemini/i.test(one.text));
    if (geminis.length !== 1 || geminis[0].id !== "gemini") throw new Error(`Gemini shows ${geminis.length} times: ${JSON.stringify(geminis)}`);
    const jargon = shown.filter(one => /\bACP\b|Antigravity/.test(one.text));
    if (jargon.length > 0) throw new Error(`a picker label names the harness: ${jargon.map(one => one.text).join(", ")}`);
    // A ready agent is chosen first, and the Start button says which.
    const start = on.locator("[data-direct-chat-new-composer] button[type=submit]");
    if (!/Start with Claude/.test(await start.innerText())) throw new Error(`the Start button reads ${await start.innerText()}`);
    await pickerShots(on, "1-new-chat");

    // Each agent that can't chat yet says why, with its in-app Settings link, when it's picked.
    for (const agent of inventory.filter(one => !one.chat.ready)) {
      await pick(agent.id);
      const fix = on.locator("[data-direct-chat-provider-fix]");
      await waitFor(fix, `${agent.id}'s fix`, { timeoutMs: 10_000, seen: () => saysNow(on) });
      const said = (await fix.innerText()).replace(/\s+/g, " ");
      const expectedHref = agent.chat.mark === "check it first" ? "/settings/models#check-agent" : "/settings/agents#providers";
      const linkHref = await fix.locator("a").getAttribute("href");
      if (!said.includes(agent.chat.reason) || !said.includes("Open settings") || linkHref !== expectedHref) {
        throw new Error(`${agent.id}'s fix reads "${said}" (href=${linkHref}), not "${agent.chat.reason}" with Open settings (${expectedHref})`);
      }
      if (await start.isEnabled()) throw new Error(`Start is offered for ${agent.id}, which can't chat yet`);
      if (await on.locator("[data-direct-chat-model-select]").isEnabled()) throw new Error(`${agent.id}'s models can be chosen before it can chat`);
    }
    await pick("opencode");
    await pickerShots(on, "2-check-it-first");
    await pick("openrouter");
    await pickerShots(on, "3-add-a-key");

    // A long model name: chosen, it stays inside the phone's width (pickerShots checks every size for sideways scroll).
    await pick("codex");
    const model = on.locator("[data-direct-chat-model-select]");
    await model.selectOption(LONG_SLUG);
    if ((await model.locator("option:checked").innerText()).trim() !== LONG_MODEL) throw new Error(`the long model reads ${await model.locator("option:checked").innerText()}`);
    await pickerShots(on, "4-long-model", { check: async () => {
      const box = await model.boundingBox();
      const width = await on.evaluate(() => window.innerWidth);
      if (box === null || box.x < 0 || box.x + box.width > width + 1) throw new Error(`the model picker runs past the screen's edge at ${width} wide: ${JSON.stringify(box)}`);
    } });

    // A ready agent starts a chat: Claude, scripted, answers in the chat's own page.
    script({ role: "chat", when: [/Where is the discount worked out\?/], answer: { text: "In src/price.js: priceWithDiscount(price, percent) takes the percentage off the price." } });
    await pick("claude");
    await on.fill("#dc-new-prompt", "Where is the discount worked out?");
    await Promise.all([on.waitForURL(/\/direct-chats\/[0-9a-f]{32}$/, { timeout: 60_000 }), start.click()]);
    const answered = on.locator("[data-turn]", { hasText: "priceWithDiscount(price, percent)" });
    await until("Claude's answer in the chat", async () => {
      if (await answered.count() > 0) return true;
      await on.reload();
      return false;
    }, { timeoutMs: 90_000, everyMs: 1000, seen: () => saysNow(on) });
    const thread = rowsOf("SELECT provider, model_id FROM direct_chat_thread")[0];
    if (thread?.provider !== "claude") throw new Error(`the chat runs on ${JSON.stringify(thread)}`);
    // The chat's own picker shows the same agents, once each.
    const again = await on.locator("[data-direct-chat-agent]").evaluateAll(all => all.map(one => one.getAttribute("data-direct-chat-agent")));
    if (JSON.stringify(again) !== JSON.stringify(expected)) throw new Error(`the chat's picker offers ${again.join(", ")}`);
    await pickerShots(on, "5-chat", { at: answered.first() });
    // Picked in the chat, an agent that can't chat yet shows its fix, and the chat isn't switched to it.
    await on.selectOption("#dc-agent-select", "pi");
    await waitFor(on.locator("[data-direct-chat-provider-fix]"), "Pi's fix in the chat", { timeoutMs: 10_000, seen: () => saysNow(on) });
    await pickerShots(on, "5b-chat-unready");
    if (rowsOf("SELECT provider FROM direct_chat_thread")[0]?.provider !== "claude" || rowsOf("SELECT COUNT(*) AS n FROM direct_chat_turn WHERE switched_from_provider IS NOT NULL")[0]?.n !== 0) throw new Error("picking an agent that can't chat switched the chat");
    await on.reload();

    const replyDraft = on.locator("#direct-chat-reply");
    await replyDraft.fill("Explain the discount.");
    await replyDraft.fill("Explain the discount and show an example.");
    await on.reload();
    await until("the reply draft to return", async () => (await replyDraft.inputValue()).endsWith("an example."));
    await replyDraft.press("Control+z");
    if (await replyDraft.inputValue() !== "Explain the discount.") throw new Error("Reload lost the previous reply edit.");
    await replyDraft.press("Control+Shift+z");
    if (!(await replyDraft.inputValue()).endsWith("an example.")) throw new Error("Redo lost the latest reply edit.");

    // A refused model: the turn stops, and the chat says why in plain words.
    const refusal = "Claude Fable isn't available on this plan. Choose another model.";
    script({ role: "chat", when: [/Write a haiku about the discount/], answer: { fail: refusal } });
    await on.fill("#direct-chat-reply", "Write a haiku about the discount.");
    await Promise.all([on.waitForNavigation(), on.locator('form[action$="/reply"] button[type=submit]').click()]);
    const failed = on.locator("[data-turn]", { hasText: "Write a haiku about the discount." }).locator(".k-notice, [role=alert]");
    await until("the refused turn's words", async () => {
      if (await failed.count() > 0) return true;
      await on.reload();
      return false;
    }, { timeoutMs: 90_000, everyMs: 1000, seen: () => saysNow(on) });
    const words = (await failed.first().innerText()).replace(/\s+/g, " ").trim();
    if (!words.includes(refusal)) throw new Error(`the refused turn says "${words}"`);
    if (/[{}[\]]|stderr|exit code|Error:|at \S+:\d+/.test(words)) throw new Error(`the refused turn shows internals: ${words}`);
    await pickerShots(on, "6-refused", { at: failed.first() });
    return { agents: expected, chat: thread };
  } finally {
    await install.stop();
  }
});

/** Stand-in Claude CLI for the live Direct Chat journey: streams tool steps, markdown, edits a file, holds on a long turn until SIGTERM, and continues cleanly after Stop. */
function liveDirectChatAgents({ bin }) {
  const scriptSource = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "--version" || args[0] === "-v") { console.log("2.1.99 (Claude Code)"); process.exit(0); }
if (args[0] === "--help") { console.log("Usage: claude [options] (direct-chat live stand-in)\\n  --max-budget-usd <amount>"); process.exit(0); }
if (args[0] === "auth") { console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", email: "journeys@example.invalid", subscriptionType: "max" })); process.exit(0); }
if (args[0] === "mcp") { console.log("[]"); process.exit(0); }

const say = obj => process.stdout.write(JSON.stringify(obj) + "\\n");
const usage = { input_tokens: 1800, output_tokens: 420, cache_creation_input_tokens: 0, cache_read_input_tokens: 1200 };
const session = "sess-direct-chat-live-1";

// With Turbo enabled this stand-in never executes the proposed commands.
if (args.includes("--permission-prompt-tool")) {
  const lines = require("node:readline").createInterface({ input: process.stdin });
  const commands = ["npm test", "git push"];
  let index = 0;
  function ask(hook) {
    const tool_use_id = "turbo_" + index, input = { command: commands[index] };
    const request = hook
      ? { subtype: "hook_callback", callback_id: "g1", tool_use_id, input: { cwd: process.cwd(), tool_name: "Bash", tool_input: input } }
      : { subtype: "can_use_tool", tool_use_id, tool_name: "Bash", input };
    say({ type: "control_request", request_id: request.subtype + index, request });
  }
  lines.on("line", line => {
    const frame = JSON.parse(line);
    if (frame.request?.subtype === "initialize") {
      say({ type: "control_response", response: { request_id: frame.request_id, subtype: "success", response: {} } });
    } else if (frame.type === "user") ask(true);
    else {
      const response = frame.response.response;
      if (response.hookSpecificOutput?.permissionDecision === "ask") return ask(false);
      if (++index < commands.length) return ask(true);
      const text = response.behavior === "allow" ? "You allowed the push. This copy has no remote." : "The changes stayed in this copy.";
      say({ type: "result", subtype: "success", is_error: false, session_id: session, result: text, usage });
    }
  });
  return;
}

function readPrompt() {
  const dash = args.indexOf("--");
  if (dash >= 0 && args[dash + 1] !== undefined) return args.slice(dash + 1).join(" ");
  const pIdx = args.indexOf("-p");
  if (pIdx >= 0 && args[pIdx + 1] && !args[pIdx + 1].startsWith("-")) return args[pIdx + 1];
  // Live input (what Direct Chat sends): the message is the first user frame on stdin, which stays open until the answer.
  if (args.includes("--input-format")) {
    let seen = "";
    const chunk = Buffer.alloc(65536);
    for (;;) {
      let read = 0;
      try { read = fs.readSync(0, chunk, 0, chunk.length, null); } catch (error) { if (error.code === "EAGAIN") continue; return ""; }
      if (read === 0) return "";
      seen += chunk.toString("utf8", 0, read);
      for (const line of seen.split("\\n").slice(0, -1)) {
        try {
          const frame = JSON.parse(line);
          if (frame.type !== "user") continue;
          const content = frame.message?.content;
          return typeof content === "string" ? content : (content ?? []).map(block => block.text ?? "").join("");
        } catch { /* not a frame */ }
      }
    }
  }
  try { return fs.readFileSync(0, "utf8"); } catch { return ""; }
}

const prompt = readPrompt();
say({ type: "system", subtype: "init", session_id: session, cwd: process.cwd(), model: "claude-sonnet-5-5", tools: [], mcp_servers: [], permissionMode: "default" });

if (/Check the (payment connection|backup provider)/.test(prompt) || process.env.PAYMENTS_KEY || process.env.BACKUP_KEY || process.env.STRIPE_KEY || process.env.CHECKOUT_KEY) {
  (${secretAgent.toString()})(args, fs, say, session, usage, prompt).catch(() => {
    say({ type: "result", is_error: true, result: "The payment check failed.", usage });
  });
} else if (prompt.includes("Draft the rounding note") || prompt.includes("Check the note without editing")) {
  if (prompt.includes("Draft the rounding note")) {
    const fence = "-".repeat(5);
    fs.writeFileSync("example.txt", "shortTail==\\n" + fence + "END OPENSSH PRIVATE KEY" + fence + "\\n");
    fs.writeFileSync("rounding.md", "Round the final price once.\\nKeep the original precision while applying each discount. Round to the nearest cent only after applying the last discount so the receipt matches the checkout total.\\n");
  }
  say({ type: "result", subtype: "error_during_execution", is_error: true, result: "The model connection closed.", session_id: session, usage });
} else if (prompt.includes("Save the rounding note")) {
  say({ type: "assistant", message: { content: [{ type: "tool_use", id: "save", name: "Edit", input: { file_path: "README.md" } }] } });
  fs.appendFileSync("README.md", "Round totals once.\\n");
  say({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "save" }] } });
  say({ type: "assistant", message: { content: [{ type: "text", text: "I saved the note." }] } });
  process.exitCode = 1;
} else if (prompt.includes("Check the saved note")) {
  const once = fs.readFileSync("README.md", "utf8").split("Round totals once.").length === 2;
  const resumed = args.includes("--resume") && args[args.indexOf("--resume") + 1] === session;
  say({ type: "result", session_id: session, is_error: !once || !resumed, result: once && resumed ? "The note appears once." : "Could not verify the original session and edit.", usage });
} else if (prompt.includes("Run the long audit")) {
  say({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "scan", description: "Find discount rules" }] });
  say({ type: "result", result: "I started the scan.", total_cost_usd: 0.01, usage });
  say({ type: "system", subtype: "background_tasks_changed", tasks: [] });
  say({ type: "stream_event", event: { type: "message_start" } });
  const readId = "toolu_long_read";
  const bashId = "toolu_long_bash";
  say({ type: "assistant", parent_tool_use_id: null, session_id: session, message: { id: "msg_l1", role: "assistant", content: [{ type: "tool_use", id: readId, name: "Read", input: { file_path: "README.md" } }] } });
  say({ type: "user", parent_tool_use_id: null, session_id: session, message: { id: "msg_l2", role: "user", content: [{ type: "tool_result", tool_use_id: readId, content: "# Shop\\n", is_error: false }] } });
  say({ type: "assistant", parent_tool_use_id: null, session_id: session, message: { id: "msg_l3", role: "assistant", content: [{ type: "tool_use", id: bashId, name: "Bash", input: { command: "npm run audit:full" } }], usage } });
  say({ type: "stream_event", parent_tool_use_id: null, session_id: session, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Checked README.md and started the full audit..." } } });
  const stopNow = () => process.exit(143);
  process.on("SIGTERM", stopNow);
  process.on("SIGINT", stopNow);
  setTimeout(() => process.exit(0), 60_000); // guard: bound safety ceiling if SIGTERM never arrives
} else if (prompt.includes("Continue with a short summary")) {
  const readId = "toolu_cont_read";
  say({ type: "assistant", parent_tool_use_id: null, session_id: session, message: { id: "msg_c1", role: "assistant", content: [{ type: "tool_use", id: readId, name: "Read", input: { file_path: "README.md" } }] } });
  say({ type: "user", parent_tool_use_id: null, session_id: session, message: { id: "msg_c2", role: "user", content: [{ type: "tool_result", tool_use_id: readId, content: "ok", is_error: false }] } });
  const text = "Continued after stopping: **README.md** is ready to ship.";
  say({ type: "assistant", parent_tool_use_id: null, session_id: session, message: { id: "msg_c3", role: "assistant", content: [{ type: "text", text }], usage } });
  say({ type: "result", subtype: "success", is_error: false, duration_ms: 900, duration_api_ms: 800, num_turns: 1, result: text, session_id: session, total_cost_usd: 0.002, usage });
} else {
  const readId = "toolu_t1_read";
  const bashId = "toolu_t1_bash";
  const editId = "toolu_t1_edit";
  say({ type: "assistant", parent_tool_use_id: null, session_id: session, message: { id: "msg_1", role: "assistant", content: [{ type: "tool_use", id: readId, name: "Read", input: { file_path: "src/price.js" } }] } });
  say({ type: "user", parent_tool_use_id: null, session_id: session, message: { id: "msg_2", role: "user", content: [{ type: "tool_result", tool_use_id: readId, content: "export function priceWithDiscount() {}", is_error: false }] } });
  say({ type: "assistant", parent_tool_use_id: null, session_id: session, message: { id: "msg_3", role: "assistant", content: [{ type: "tool_use", id: bashId, name: "Bash", input: { command: "npm test" } }] } });
  say({ type: "user", parent_tool_use_id: null, session_id: session, message: { id: "msg_4", role: "user", content: [{ type: "tool_result", tool_use_id: bashId, content: "4 passed", is_error: false }] } });
  try { fs.appendFileSync(path.join(process.cwd(), "README.md"), "\\nDiscount rounding verified.\\n"); } catch {}
  say({ type: "assistant", parent_tool_use_id: null, session_id: session, message: { id: "msg_5", role: "assistant", content: [{ type: "tool_use", id: editId, name: "Edit", input: { file_path: "README.md" } }] } });
  say({ type: "user", parent_tool_use_id: null, session_id: session, message: { id: "msg_6", role: "user", content: [{ type: "tool_result", tool_use_id: editId, content: "edited", is_error: false }] } });
  const text = [
    "## Discount check",
    "",
    "Reviewed README.md and verified the discount helper.",
    "",
    "| Case | Price | Discount | Total |",
    "| --- | ---: | ---: | ---: |",
    "| Standard | $100 | 15% | $85 |",
    "| Cap | $50 | 0% | $50 |",
    "",
    "\`\`\`js",
    "export function applyDiscount(price, pct) {",
    "  return price * (1 - pct / 100);",
    "}",
    "\`\`\`",
  ].join("\\n");
  say({ type: "assistant", parent_tool_use_id: null, session_id: session, message: { id: "msg_7", role: "assistant", content: [{ type: "text", text }], usage } });
  say({ type: "result", subtype: "success", is_error: false, duration_ms: 1400, duration_api_ms: 1200, num_turns: 1, result: text, session_id: session, total_cost_usd: 0.004, usage });
}
`;
  // The command is a /bin/sh wrapper, as the scripted provider's are: a `#!` naming this Node directly makes Toolroll
  // check that Node's folders, and a CI runner's tool cache is group-writable, so its sign-in check rightly refuses it.
  writeFileSync(join(bin, "claude-stand-in.cjs"), scriptSource.replace(/^#![^\n]*\n/, ""));
  writeFileSync(join(bin, "claude"), `#!/bin/sh\nexec ${shellWord(process.execPath)} ${shellWord(join(bin, "claude-stand-in.cjs"))} "$@"\n`);
  chmodSync(join(bin, "claude"), 0o755);
}

await journey("direct-chat", SCRIPTED, "Secret card", [], async () => {
  const install = await freshInstall("dc-secret", { claude: false, laptop: true, agents: liveDirectChatAgents });
  try {
    await secretJourney(w, install, async on => {
      await watchHydration(on);
      await on.goto(install.link);
      await on.goto(`${install.base}/welcome`);
      await waitForClaudeSignIn(on, install, "Claude Code signed in");
      const use = on.locator('[data-agent="claude"] button', { hasText: "Use this one" });
      if (await use.count()) await Promise.all([on.waitForNavigation(), use.click()]);
      await Promise.all([on.waitForNavigation(), on.locator('form[action="/welcome/sample"] button').click()]);
      await waitForSampleProject(on);
    }, async chat => {
      await onePasswordJourney(w, install, chat);
      await secretEntryJourney(w, install, chat);
    });
  } finally { await install.stop(); }
});

await journey("direct-chat", SCRIPTED, "Turbo mode asks before a risky step", [], async () => {
  const install = await freshInstall("dc-turbo", { claude: false, laptop: true, agents: liveDirectChatAgents });
  try {
    const context = await w.browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
    const on = await context.newPage();
    w.openPages.push(on);
    on.on("pageerror", error => { if (!SKIPPED_FADE.test(String(error))) w.problems.push(`Turbo mode: ${String(error)}`); });
    await watchHydration(on);
    await on.goto(install.link);
    await on.goto(`${install.base}/welcome`);
    await waitForClaudeSignIn(on, install, "Claude Code signed in");
    const use = on.locator('[data-agent="claude"] button', { hasText: "Use this one" });
    if (await use.count()) await Promise.all([on.waitForNavigation(), use.click()]);
    await Promise.all([on.waitForNavigation(), on.locator('form[action="/welcome/sample"] button').click()]);
    await waitForSampleProject(on);

    const alwaysAsks = "Deleting files or replacing whole files, sending data off this computer, installing software, and using secrets or files outside this chat.";
    const pictures = async (name, target) => {
      for (const colorScheme of ["light", "dark"]) {
        await on.emulateMedia({ colorScheme });
        for (const [width, height] of [[1280, 800], [390, 844]]) {
          await on.setViewportSize({ width, height });
          await settle(on);
          await target.scrollIntoViewIfNeeded();
          await on.evaluate(() => document.fonts.ready.then(() => undefined));
          await settle(on);
          const problem = await target.evaluate(el => {
            const box = el.getBoundingClientRect();
            if (document.documentElement.scrollWidth > innerWidth + 1 || box.left < -1 || box.right > innerWidth + 1) return "horizontal overflow";
            const light = rgb => {
              const channels = rgb.match(/[\d.]+/g).slice(0, 3).map(v => Number(v) / 255)
                .map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
              return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
            };
            for (const button of document.querySelectorAll('.dc-ask .k-btn-primary, .dc-header .k-seg > [aria-pressed="true"]')) {
              const style = getComputedStyle(button);
              const a = light(style.color), b = light(style.backgroundColor);
              if (!((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= 4.5)) return "low contrast on " + button.innerText;
            }
            if (el.matches("#turbo") && getComputedStyle(el.querySelector(".turbo-scopes")).borderBottomWidth !== "0px") return "trailing scope divider";
            const toggle = el.querySelector(".dc-activity-toggle");
            if (toggle && getComputedStyle(toggle).borderTopColor !== getComputedStyle(document.querySelector(".dc-header")).borderBottomColor) return "activity divider";
            if (el.matches(".dc-ask")) {
              const composer = document.querySelector(".dc-composer").getBoundingClientRect();
              if (box.bottom > composer.top || composer.bottom > innerHeight + 1) return "composer overlap";
              if (el.querySelector(".dc-ask-buttons").getBoundingClientRect().bottom > box.bottom + 1) return "actions clipped";
              if ([...el.querySelectorAll("button")].some(b => b.scrollWidth > b.clientWidth + 1 || (innerWidth === 390 && b.offsetHeight < 44))) return "button size";
              const command = getComputedStyle(el.querySelector("pre"));
              const reason = getComputedStyle(el.querySelector("p.dc-turbo-note"));
              if (command.backgroundColor !== "rgba(0, 0, 0, 0)") return "opaque command";
              if (innerWidth === 390 && (parseFloat(command.fontSize) < parseFloat(getComputedStyle(el.querySelector(".dc-ask-title")).fontSize)
                || parseFloat(command.fontSize) <= parseFloat(reason.fontSize))) return "small command";
              const a = light(reason.color), b = light(getComputedStyle(el).backgroundColor);
              if (!((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= 4.5)) return "low contrast reason";
            }
          });
          if (problem) throw Error(`${name} at ${width}: ${problem}`);
          await on.screenshot({ path: join(w.out, `turbo-${name}-${colorScheme}-${width}.png`), animations: "disabled" });
        }
      }
      await on.setViewportSize({ width: 1280, height: 800 });
      await on.emulateMedia({ colorScheme: "light" });
    };

    // Laptop installs start passwordless. Set the synthetic owner's password before enabling Turbo.
    const password = "a long laptop password";
    await on.goto(`${install.base}/password/set?next=%2Fsettings%2Fproject`);
    const set = on.locator('form[action="/password/set"]');
    await set.locator('[name="password"]').fill(password);
    await set.locator('[name="again"]').fill(password);
    await Promise.all([on.waitForNavigation(), set.locator('button[type="submit"]').click()]);
    const { settings, mode } = await turnOnTurbo(on, install.base, password);
    if (await mode.getAttribute("aria-checked") !== "true" || await settings.getByRole("switch", { checked: true }).count() !== 5) throw Error("Turbo scopes not enabled");
    if (await settings.getByRole("switch").count() !== 5) throw Error("Expected only Turbo mode and its four routine steps");
    await pictures("settings", settings);
    if (!(await settings.innerText()).includes("Always asks before " + alwaysAsks.toLowerCase())) throw Error("Missing Turbo limits in settings");
    await settings.getByText("Other permissions", { exact: true }).click();
    await waitFor(settings.locator("details").getByText(/Tests and builds run project code/), "project code disclosure");
    await settings.getByText("Other permissions", { exact: true }).click();

    const prompt = "Check the discount and push the fix";
    await on.goto(`${install.base}/direct-chats`);
    await untilHydrated(on);
    await on.fill("#dc-new-prompt", prompt);
    await Promise.all([on.waitForURL(/\/direct-chats\/[0-9a-f]{32}$/), on.locator("[data-direct-chat-new-composer] button[type=submit]").click()]);
    const chat = new URL(on.url()).pathname;
    const card = on.locator(".dc-ask");
    const button = name => on.getByRole("button", { name, exact: true });
    const ask = async command => {
      await waitFor(card.locator("pre", { hasText: command }), command, { seen: () => saysNow(on) });
      if (await card.count() !== 1 || await card.locator("pre").innerText() !== command) throw Error("Expected one exact command");
      await waitFor(on.locator("[data-turn]").last().getByText("Needs you", { exact: true }), "Needs you");
    };
    const send = async text => {
      const turns = await on.locator("[data-turn]").count();
      await on.fill("#direct-chat-reply", text);
      await on.locator("#direct-chat-reply").press("Enter");
      // A reply sent as the last answer settles is queued on this page; any other reloads it.
      await waitFor(on.locator("[data-turn]").nth(turns).getByText(text, { exact: true }), text, { seen: () => saysNow(on) });
    };
    // The stand-in cannot reach git push until npm test has been approved.
    await ask("git push");
    await pictures("ask", card);
    await on.evaluate(async () => {
      const response = await fetch("/settings/general?appearance=1&palette=fern-print");
      const { css } = await response.json();
      if (!css) throw Error("Missing Fern Print palette");
      const style = document.createElement("style");
      style.textContent = css;
      document.head.append(style);
      const root = document.documentElement;
      const before = getComputedStyle(root).getPropertyValue("--tr-surface-window");
      root.dataset.theme = "fern-print";
      root.dataset.accent = "theme";
      if (before === getComputedStyle(root).getPropertyValue("--tr-surface-window")) throw Error("Theme did not apply");
    });
    await pictures("synthetic-theme", card);
    await on.goto(install.base + "/");
    await untilHydrated(on);
    const waiting = on.locator('[data-card^="turbo:"]');
    await waitFor(waiting.getByText(prompt, { exact: true }), "the waiting chat title", { seen: () => saysNow(on) });
    await pictures("needs-you", waiting);
    await waiting.getByRole("link", { name: "Open chat" }).click();
    await on.waitForURL(install.base + chat);
    await ask("git push");
    await button("Don't allow").click();
    await waitFor(on.getByText("The changes stayed in this copy.", { exact: true }), "denied push");
    await send("Run the tests and try the push again");
    await ask("git push");
    await button("Allow once").click();
    await waitFor(on.getByText("You allowed the push. This copy has no remote.", { exact: true }), "allowed push");
    await on.getByText("Turbo mode on", { exact: true }).click();
    const activity = on.locator(".dc-activity-toggle");
    await waitFor(activity, "automatic step count");
    if (await activity.locator(".tabular-nums").innerText() !== "2 automatic" ||
        (await activity.textContent()).trim() !== "Activity 2 automatic") throw Error("Expected two automatic approvals in Activity");
    if (!await on.locator(".dc-turbo").getByText(alwaysAsks, { exact: true }).count()) throw Error("Missing Turbo limits in chat");
    const projectCode = on.locator(".dc-turbo").getByText("Tests and builds run project code.", { exact: true });
    if (!await projectCode.isVisible()) throw Error("Missing project code warning in chat");
    await pictures("details", on.locator(".dc-turbo .dc-usage-pop"));
    await activity.click();
    const list = on.locator(".dc-activity");
    await waitFor(list.getByText("Not allowed", { exact: false }), "the denied push");
    if (await list.getByText(/^Allowed by /).count() !== 1 || await list.getByText("Ran npm test", { exact: true }).count() !== 2) throw Error(await list.innerText());
    await pictures("activity", on.locator(".dc-turbo .dc-usage-pop"));
    await on.locator(".dc-turbo").getByRole("button", { name: "Pause", exact: true }).click();
    await waitFor(on.locator(".dc-turbo-line", { hasText: "Turbo mode paused" }), "paused");
    await on.keyboard.press("Escape");
    await send("Run the tests once more");
    await ask("npm test");
    await pictures("paused", card);
    // Additional read-only display fixtures during the same wait. Never answer a substituted card.
    const detailUrl = install.base + "/engine" + chat + "?inline=1&queue=1";
    const sample = await (await on.request.get(detailUrl)).json();
    const original = sample.guardrails.pending[0];
    const long = "git push origin " + "discount-".repeat(350) + "rounding";
    const hidden = { ...original, id: 900002, title: "Requested a tool", hidden: true,
      detail: "The input may contain a secret.", reason: "The input may contain a secret." };
    sample.guardrails.pending = [
      { ...original, id: 900001, title: "git push", detail: JSON.stringify({ tool: "Bash", input: { command: long } }) },
      hidden, { ...original, id: 900003 },
    ];
    await on.route(detailUrl, route => route.fulfill({ json: sample }));
    await waitFor(card.getByText("1 of 3"), "parallel requests");
    await on.evaluate(() => { document.documentElement.style.fontSize = "125%"; });
    await card.getByRole("button", { name: "Show all" }).click();
    await waitFor(card.getByText(long), "the entire long command");
    await pictures("synthetic-long", card);
    if (!await card.locator("pre + .dc-ask-more + .dc-turbo-note + .dc-ask-buttons").count()) throw Error("Command controls separated from command");
    const back = on.viewportSize();
    const moreBelow = card.getByRole("button", { name: "More below" });
    const commandBox = card.locator("pre");
    const position = () => commandBox.evaluate(el => ({ top: el.scrollTop, height: el.clientHeight, end: el.scrollHeight }));
    for (const viewport of [back, { width: 390, height: 844 }]) {
      await on.setViewportSize(viewport);
      await commandBox.evaluate(el => { el.scrollTop = 0; });
      await waitFor(moreBelow, "more of the command");
      let before = await position();
      if (before.top !== 0 || before.end <= 2 * before.height) throw Error("Expected a multi-page command");
      while (await moreBelow.isVisible()) {
        await moreBelow.click();
        await settle(on);
        const after = await position();
        const moved = after.top - before.top;
        if (!(moved > 0 && moved < before.height)) throw Error(`More below moved ${moved}px in a ${before.height}px viewport`);
        const focus = await moreBelow.isVisible() ? moreBelow : commandBox;
        if (!await focus.evaluate(el => el === document.activeElement)) throw Error("Lost focus paging the command");
        before = after;
      }
      if (before.top + before.height < before.end) throw Error("More below disappeared before the last line");
      await commandBox.evaluate(el => { el.scrollTop -= 1; });
      await settle(on);
      if (await moreBelow.isVisible()) throw Error("More below reappeared within one pixel of the end");
    }
    await waitFor(moreBelow, "the end of the command", { state: "hidden" });
    await on.setViewportSize(back);
    await on.evaluate(() => { document.documentElement.style.removeProperty("font-size"); });
    const path = "src/" + "checkout/discounts/".repeat(10) + "rounding.ts";
    sample.guardrails.pending[0] = { ...original, id: 900004, detail: JSON.stringify({ tool: "Read", input: { file_path: path } }) };
    await waitFor(card.getByText("Read " + path), "long file path");
    await pictures("synthetic-path", card);
    sample.guardrails.pending.shift();
    await waitFor(card.getByText(hidden.reason), "hidden input");
    if (await button("Allow once").count()) throw Error("Hidden input offered approval");
    await pictures("synthetic-hidden", card);
    const header = on.locator(".dc-turbo-line");
    const popover = on.locator(".dc-turbo .dc-usage-pop");
    sample.guardrails = { ...sample.guardrails, state: "on", line: "Turbo mode on", scopes: [], pending: [], canResume: false, canPause: true };
    await waitFor(header.filter({ hasText: "Turbo mode on" }), "Turbo without routine steps");
    await header.click();
    await waitFor(popover.getByText("No routine steps selected."), "empty selection");
    if (await projectCode.isVisible()) throw Error("Unexpected project code warning without checks");
    await pictures("synthetic-no-scopes", popover);
    for (const agent of ["Codex", "Gemini"]) {
      const line = agent + " runs without asking";
      sample.thread.provider = agent.toLowerCase();
      const coverage = "Turbo mode covers Claude chats only for now.";
      sample.guardrails = { ...sample.guardrails, governed: false, line, note: agent === "Codex" ? null : coverage };
      await waitFor(header.filter({ hasText: line }), line);
      await waitFor(popover.filter({ hasText: coverage }), "agent coverage");
      if (await activity.count()) throw Error("Uncovered agent shows Turbo activity");
      await pictures("synthetic-" + agent.toLowerCase(), popover);
    }
    await on.keyboard.press("Escape");
    await on.unroute(detailUrl);
    await ask("npm test");

    const stepsUrl = install.base + "/engine" + chat + "/steps";
    const pendingActivity = Promise.withResolvers();
    await on.route(stepsUrl, async route => {
      await pendingActivity.promise;
      await route.fulfill({ status: 503, json: { error: "Activity unavailable." } });
    });
    await header.click();
    await activity.click();
    try {
      await waitFor(list.getByRole("status"), "loading activity");
      await pictures("synthetic-loading", popover);
    } finally {
      pendingActivity.resolve();
    }
    await waitFor(list.getByRole("button", { name: "Try again" }), "failed activity");
    await pictures("synthetic-failure", on.locator(".dc-turbo .dc-usage-pop"));
    await on.unroute(stepsUrl);
    await on.route(stepsUrl, route => route.fulfill({ json: { steps: [], next: null } }));
    await list.getByRole("button", { name: "Try again" }).click();
    await waitFor(list.filter({ hasText: "Nothing yet." }), "empty activity");
    await pictures("synthetic-empty", on.locator(".dc-turbo .dc-usage-pop"));
    await on.unroute(stepsUrl);
    await on.keyboard.press("Escape");
    await ask("npm test");
    const answerUrl = install.base + "/engine" + chat + "/steps/*";
    await on.route(answerUrl, route => route.fulfill({ status: 503, json: { error: "Couldn’t save. Try again." } }));
    await button("Don't allow").click();
    await waitFor(card.getByRole("alert"), "answer failure");
    await pictures("synthetic-error", card);
    await on.unroute(answerUrl);

    await button("Don't allow").click();
    await ask("git push");
    await button("Don't allow").click();
    await waitFor(on.locator("[data-turn]").last().getByText("The changes stayed in this copy."), "the final denial");
    await on.goto(`${install.base}/settings/project#turbo`);
    await untilHydrated(on);
    await Promise.all([on.waitForEvent("load"), settings.getByRole("button", { name: "Resume" }).click()]);
    await untilHydrated(on);
    if (await settings.getByText(/^Paused by /).count()) throw Error("Turbo is still paused");
    const read = settings.getByRole("switch", { name: "Read files" });
    await Promise.all([on.waitForEvent("load"), read.click()]);
    await untilHydrated(on);
    if (await read.getAttribute("aria-checked") !== "false") throw Error("Read still enabled");
    await kitSave(on, settings.locator("#turbo-read"), { button: read, password });
    if (await read.getAttribute("aria-checked") !== "true") throw Error("Read still disabled");
    await context.close();
  } finally {
    await install.stop();
  }
});

await journey("direct-chat", SCRIPTED, "Direct Chat live turn: sending, seeing steps, stopping and continuing", [], async () => {
  const { sendIdleDirectChatReply, reviewThreadDiff } = await import("./direct-chat-comments.mjs");
  const install = await freshInstall("dc-live", { claude: false, laptop: true, agents: liveDirectChatAgents });
  try {
    const context = await w.browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    const on = await context.newPage();
    w.openPages.push(on);
    on.on("pageerror", error => { if (!SKIPPED_FADE.test(String(error))) w.problems.push(`direct-chat live on ${on.url()}: ${String(error)}`); });
    await on.goto(install.link);
    await on.goto(`${install.base}/welcome`);
    await waitFor(on.locator("[data-welcome]"), "the welcome", { timeoutMs: 30_000, seen: () => saysNow(on) });
    await waitForClaudeSignIn(on, install, "Claude Code signed in");
    const use = on.locator('[data-agent="claude"] button', { hasText: "Use this one" });
    if (await use.count() > 0) await Promise.all([on.waitForNavigation(), use.click()]);
    await Promise.all([on.waitForNavigation(), on.locator('form[action="/welcome/sample"] button').click()]);
    await waitForSampleProject(on);

    // 1. Send the first message from New chat and wait for live completion (no reload).
    await on.goto(`${install.base}/direct-chats`);
    await waitFor(on.locator("#dc-new-prompt"), "the new chat composer", { timeoutMs: 30_000, seen: () => saysNow(on) });
    await until("Start with Claude ready", async () => on.locator("[data-direct-chat-new-composer] button[type=submit]").isEnabled(), { timeoutMs: 30_000, everyMs: 300 });
    await on.fill("#dc-new-prompt", "Audit the discount math");
    await Promise.all([on.waitForURL(/\/direct-chats\/[0-9a-f]{32}$/, { timeout: 60_000 }), on.locator("[data-direct-chat-new-composer] button[type=submit]").click()]);

    // Rendered markdown arrives live without a page reload: heading, table, code block with Copy, inline code-style file link, folded steps.
    const firstTurn = on.locator("[data-turn]").first();
    await waitFor(firstTurn.locator("h2", { hasText: "Discount check" }), "the rendered markdown heading", { timeoutMs: 60_000, seen: () => saysNow(on) });
    await waitFor(firstTurn.locator("table.dc-table"), "the rendered markdown table", { timeoutMs: 10_000 });
    const tableText = await firstTurn.locator("table.dc-table").innerText();
    if (!tableText.includes("Standard") || !tableText.includes("$85")) throw new Error(`table missing expected cells: ${tableText}`);
    await waitFor(firstTurn.locator(".lc-code .lc-codecopy", { hasText: "Copy" }), "the code block copy button", { timeoutMs: 10_000 });

    // Steps folded into one line once done; opening shows plain step rows in order.
    const workSummary = firstTurn.locator("[data-direct-chat-work] summary").first();
    await waitFor(workSummary, "the folded work summary", { timeoutMs: 10_000 });
    const summaryText = (await workSummary.innerText()).replace(/\s+/g, " ").trim();
    if (!/3 steps/.test(summaryText)) throw new Error(`unexpected work summary: ${summaryText}`);
    await workSummary.click();
    const stepRows = await firstTurn.locator("[data-direct-chat-work] [data-direct-chat-step]").allInnerTexts();
    const joinedSteps = stepRows.join(" | ");
    if (!joinedSteps.includes("Read src/price.js") || !joinedSteps.includes("Ran npm test") || !joinedSteps.includes("Edited README.md")) {
      throw new Error(`expected step rows missing: ${joinedSteps}`);
    }

    // Changed file mentioned in the answer is an inline code-style link at text size, never a tall button, and opens the Changes panel.
    const fileLink = firstTurn.locator("button.dc-file-link", { hasText: "README.md" }).first();
    await waitFor(fileLink, "the inline changed-file link", { timeoutMs: 15_000 });
    const linkBox = await fileLink.boundingBox();
    if (linkBox === null || linkBox.height > 32) throw new Error(`inline file link looks like a tall button: ${JSON.stringify(linkBox)}`);
    await fileLink.click();
    await waitFor(on.locator('[data-direct-chat-changes-panel][data-open="1"]'), "the Changes side panel", { timeoutMs: 10_000 });
    await waitFor(on.locator("[data-direct-chat-diff]"), "the diff inside Changes", { timeoutMs: 10_000 });
    await on.locator('[data-direct-chat-changes-panel] button[aria-label="Close changes"]').click();

    // 2. Send a long-running turn with Return, see open steps and live status without reloading, then Stop it.
    await sendIdleDirectChatReply(on, "Run the long audit");
    const secondTurn = on.locator("[data-turn]").nth(1);
    await waitFor(secondTurn.locator("[data-live-row]"), "the live working status row", { timeoutMs: 30_000, seen: () => saysNow(on) });
    const liveStatus = (await secondTurn.locator("[data-live-status]").innerText()).trim();
    if (!liveStatus || /working on it/i.test(liveStatus)) throw new Error(`live status should name real work, got: ${liveStatus}`);
    await until("live open steps visible", async () => {
      const workText = (await secondTurn.locator('[data-direct-chat-work="open"]').innerText().catch(() => "")).replace(/\s+/g, " ");
      return workText.includes("Read README.md") && workText.includes("npm run audit:full");
    }, { timeoutMs: 30_000, everyMs: 300 });
    const stopBtn = on.locator("[data-direct-chat-stop]");
    await waitFor(stopBtn, "the Stop button while working", { timeoutMs: 10_000 });
    await stopBtn.click();

    // Wait for stopped state without reload: keeps work and shows plain stopped notice.
    await waitFor(secondTurn.locator("[data-stopped-answer]"), "the stopped turn notice", { timeoutMs: 30_000, seen: () => saysNow(on) });
    const stoppedNotice = (await secondTurn.locator("[data-stopped-answer]").innerText()).trim();
    if (!stoppedNotice.includes("You stopped this answer.")) throw new Error(`stopped notice reads: ${stoppedNotice}`);
    await waitFor(secondTurn.getByText(/started the full audit/), "the second reply kept after Stop");
    await until("Stop replaced by Send once stopped", async () => await stopBtn.count() === 0, { timeoutMs: 15_000, everyMs: 250 });

    // 3. Continue with a follow-up turn after stopping, live without reload.
    await sendIdleDirectChatReply(on, "Continue with a short summary");
    const thirdTurn = on.locator("[data-turn]").nth(2);
    await waitFor(thirdTurn.locator("strong", { hasText: "README.md" }), "the continued turn markdown answer", { timeoutMs: 60_000, seen: () => saysNow(on) });
    const thirdWords = (await thirdTurn.innerText()).replace(/\s+/g, " ");
    if (!thirdWords.includes("Continued after stopping:")) throw new Error(`continued answer missing words: ${thirdWords}`);

    // A failure keeps just its own edits, even after another failure and a reload.
    const failed = on.locator("[data-turn]").nth(3);
    const unchanged = on.locator("[data-turn]").nth(4);
    for (const [message, turn] of [["Draft the rounding note", failed], ["Check the note without editing", unchanged]]) {
      await waitFor(on.locator('.dc-send-btn[aria-label="Send"]'), "the previous turn to finish");
      await sendIdleDirectChatReply(on, message);
      await waitFor(turn.getByText("The model connection closed."), "the reason the reply failed", { seen: () => saysNow(on) });
      if (turn === failed) await waitFor(failed.locator("[data-failed-patch] summary"), "this turn's changes");
    }
    await waitFor(on.locator('.dc-send-btn[aria-label="Send"]'), "the unchanged turn to finish");
    // Simulate a saved turn from before key markers kept their diff signs.
    const turnId = await failed.getAttribute("data-turn");
    const threadId = new URL(on.url()).pathname.split("/").pop();
    if (![threadId, turnId].every(id => /^[a-f0-9]{32}$/.test(id))) throw new Error("Missing saved turn");
    const savedPath = join(install.state, "direct-chat", "turns", threadId, turnId + ".diff.json");
    const saved = JSON.parse(readFileSync(savedPath, "utf8"));
    saved.diffText += "\ndiff --git a/old.txt b/old.txt\n@@ -1 +1 @@\n[a line was hidden]\n+shortTail==\n";
    writeFileSync(savedPath, JSON.stringify(saved));
    await on.reload();
    const changes = failed.locator("[data-failed-patch]");
    await changes.locator("summary").click();
    const patch = await changes.locator("pre").innerText();
    if (!patch.includes("+Round the final price once.") || patch.includes("README.md")) throw new Error("The failed turn showed the wrong changes");
    if (/shortTail|example\.txt|old\.txt|PRIVATE KEY/.test(patch)) throw new Error("The failed turn exposed a private-key file");
    if (await unchanged.locator("[data-failed-patch]").count()) throw new Error("The unchanged failure repeated earlier edits");

    // Verify no horizontal overflow on desktop and phone.
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await on.setViewportSize({ width, height });
      await settle(on);
      await changes.locator("summary").scrollIntoViewIfNeeded();
      await on.screenshot({ path: join(w.out, `direct-chat-failed-turn-${width}.png`) });
      const overflow = await on.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      if (overflow > 1) throw new Error(`direct-chat live scrolled sideways by ${overflow}px at ${width} wide`);
    }
    await reviewThreadDiff(on, w.out, settle);
    // A lost result must survive a refresh as an interruption. Only a new message resumes the session.
    await waitFor(on.locator('.dc-send-btn[aria-label="Send"]'), "the review's reply to finish");
    const earlier = await on.locator("[data-turn]").count();
    await sendIdleDirectChatReply(on, "Save the rounding note");
    const partial = on.locator("[data-turn]").nth(earlier);
    await waitFor(partial.getByText(/resume safely/), "the interruption after an edit");
    await on.reload();
    await waitFor(partial.getByText("I saved the note."), "the saved partial reply");
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await on.setViewportSize({ width, height });
      await settle(on);
      await waitFor(partial.getByText(/resume safely/), "how to continue after an interruption");
      const overflow = await on.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      if (overflow > 1) throw new Error(`direct-chat live scrolled sideways by ${overflow}px at ${width} wide`);
    }
    await sendIdleDirectChatReply(on, "Check the saved note");
    await waitFor(on.locator("[data-turn]").nth(earlier + 1).getByText("The note appears once."), "a continuation without a second edit");
    return { stopped: true, continued: true, commentBatches: 2, failedPatch: true, interrupted: true };
  } finally {
    await install.stop();
  }
});

await journey("canvas", SCRIPTED, "Canvas: a page attached to a thread and a task opens beside it, is compared and applied, and returns to the same place", [], async () => {
  const install = await freshInstall("canvas", { claude: false, laptop: true, agents: liveDirectChatAgents });
  const context = await w.browser.newContext({ permissions: ["clipboard-read", "clipboard-write"] });
  const failures = [];
  const monitor = on => {
    w.openPages.push(on);
    on.on("pageerror", error => { if (!SKIPPED_FADE.test(String(error))) failures.push(String(error)); });
    on.on("request", request => { if (request.url().includes("canvas-image.invalid")) failures.push("Remote image requested"); });
    on.on("console", event => {
      if (event.type() !== "error" || SKIPPED_FADE.test(event.text())) return;
      if (event.location().url === install.base + "/engine/canvas/pages/checkout" && /Failed to load resource:.*409/.test(event.text())) return;
      failures.push(event.text());
    });
  };
  const folder = w.out.includes("/evidence/") ? w.out : join("evidence", basename(w.out));
  mkdirSync(folder, { recursive: true });
  const button = (where, name) => where.getByRole("button", { name, exact: true });
  try {
    const on = await context.newPage();
    monitor(on);
    await on.goto(install.link);
    await on.goto(install.base + "/welcome");
    await waitFor(on.locator("[data-welcome]"), "Welcome", { seen: () => saysNow(on) });
    await waitForClaudeSignIn(on, install, "Claude Code signed in");
    const use = on.locator('[data-agent="claude"] button', { hasText: "Use this one" });
    if (await use.count()) await Promise.all([on.waitForNavigation(), use.click()]);
    await Promise.all([on.waitForNavigation(), on.locator('form[action="/welcome/sample"] button').click()]);
    await waitForSampleProject(on);
    const task = await fileLocally(on, install.base, "Make discounts easier to compare at checkout.");
    await on.goto(install.base + "/direct-chats");
    const start = on.locator("[data-direct-chat-new-composer] button[type=submit]");
    await until("Claude ready for the checkout review", () => start.isEnabled(), { timeoutMs: 30_000 });
    const orders = Array.from({ length: 24 }, (_, i) => "Order " + (i + 1) + " — " + (i + 2) + " units at $5, 15% off.");
    await on.fill("#dc-new-prompt", ["Check these totals before we choose the layout.", ...orders].join("\n"));
    await Promise.all([on.waitForURL(/\/direct-chats\/[0-9a-f]{32}$/), start.click()]);
    await waitFor(on.locator("[data-turn] h2", { hasText: "Discount check" }), "the scripted answer");
    const chat = on.url();
    const thread = new URL(chat).pathname.split("/").pop();
    const project = realpathSync(freshRows(install.db, "SELECT repo FROM direct_chat_thread")[0].repo);
    if (!project.startsWith(realpathSync(install.root) + "/")) throw new Error("Expected the isolated sample project");
    const { openStore } = await import("../dist/store.js");
    const { storeEvidence } = await import("../dist/evidence.js");
    const { sealVerificationReceipt } = await import("../dist/verification-evidence.js");
    const { citationRun } = await import("../test/page-evidence.mjs");
    const fixture = openStore(install.db);
    let build, failedCheck;
    try {
      const now = new Date(), id = "receipt-evidence";
      fixture.createTask({ id, title: "Check receipt discounts" }, now);
      fixture.placeTask(fixture.lookupRef(id).id, project, {}, now);
      const root = join(install.state, "evidence");
      build = citationRun(fixture, project, root, now, id, storeEvidence, sealVerificationReceipt, {
        extraPatch: "diff --git a/receipt b/receipt\nnew file mode 100644\n",
      });
      storeEvidence(fixture, root, build, "screenshot", "discounts.png", await on.screenshot(),
        "agent-claimed screenshot at evidence/discounts.png (validated png)", now);
      const followup = "receipt-formatting";
      fixture.createTask({ id: followup, title: "Check receipt formatting" }, now);
      fixture.placeTask(fixture.lookupRef(followup).id, project, {}, now);
      failedCheck = citationRun(fixture, project, root, now, followup, storeEvidence, sealVerificationReceipt, { exitCode: 2 });
    } finally { fixture.close(); }
    const path = "docs/pages/checkout.md";
    const file = join(project, path);
    const write = text => writeFileSync(file, text);
    mkdirSync(dirname(file), { recursive: true });
    const original = [
      "---", "toolroll: page/v1", "title: Checkout layout", "genre: ab-decision", "status: active",
      'updated_at: "2026-12-18T18:30:00Z"', 'thread_ids: ["' + thread + '"]', 'task_ids: ["' + task + '"]', "---",
      "Keep the discount visible before payment.", "",
      `The [[run:${build}|Build]] passed [[check:${build}|Project checks]]. See [[file:${build}/0|Cart diff]] and [[pr:${build}|Pull request]].`,
      `[[file:${build}/1|Orders]] [[file:${build}/2|Empty file]] [[check:${failedCheck}|Later checks]]`,
      "[[run:9999999|Older build]]", "",
      '<script>window.canvasRan = true</script> [Details](javascript:alert(1)) ![Receipt](https://canvas-image.invalid/receipt.png)', "",
      "## Option A: Summary", "Show one line above the total.", "",
      "## Option B: Breakdown", "List each discount.", "", "| Item | Amount |", "| --- | ---: |", "| Shipping | $5 |", "",
      "## C: Receipt", "Show the receipt after payment.", "", "## Why", "Customers can verify their savings.", "",
    ].join("\n");
    write(original);
    const git = (...args) => execFileSync("git", ["-C", project, ...args], { env: checkedEnv(install.env), stdio: "ignore" });
    for (const [title, line] of [["Receipt plan", "List the tax separately."], ["Checkout options", "Show tax after discounts."]]) {
      write(original.replace("Checkout layout", title).replace("Show the receipt after payment.", line));
      git("add", "--", path);
      git("commit", "-qm", title, "--", path);
      git("commit", "--allow-empty", "-qm", "Review totals");
    }
    write(original);
    git("add", "--", path);
    git("commit", "-qm", "Compare checkout layouts", "--", path);
    const edited = original.replace("List each discount.", "Show **each saving** beside its item.");
    const draft = "Please keep the tax calculation as it is.";
    const expected = draft + "\nGo with option B: Breakdown (docs/pages/checkout.md).";
    const card = on.locator('[data-canvas-card="checkout"]');
    const pane = on.locator('[data-canvas-pane="checkout"]');
    const opener = button(card, "Open in Canvas");
    const screen = async (tab, name) => {
      await settle(tab);
      const overflow = await tab.evaluate(() => [document.documentElement, ...document.querySelectorAll("[data-canvas-pane], [data-canvas-card], .cv-body")]
        .some(el => el.scrollWidth > el.clientWidth + 1));
      if (overflow) throw new Error(name + " overflowed");
      if (await tab.evaluate(() => window.canvasRan || !!document.querySelector('.cv-document :is(script,img,a[href^="javascript:"])'))) throw new Error("Unsafe page content");
      await tab.screenshot({ path: join(folder, name + ".png") });
    };
    // With no password set, a page can be read and compared here but not applied: the way on is said instead.
    for (const [width, height] of [[1280, 800], [390, 844]]) {
      await on.setViewportSize({ width, height });
      write(edited);
      await on.goto(chat);
      await waitFor(opener, "the attached Page with no password", { seen: () => saysNow(on) });
      if (await card.getByRole("button", { name: /^Apply/ }).count()) throw new Error("Apply offered with no password");
      await opener.click();
      await waitFor(pane.getByRole("link", { name: "Set a password to apply" }), "the way to apply");
      if (await pane.getByRole("button", { name: /^Apply/ }).count()) throw new Error("Apply offered with no password");
      await screen(on, "canvas-" + width + "-no-password");
    }
    const password = "a long laptop password";
    await Promise.all([on.waitForNavigation(), pane.getByRole("link", { name: "Set a password to apply" }).click()]);
    await on.fill('form[action="/password/set"] input[name="password"]', password);
    await on.fill('form[action="/password/set"] input[name="again"]', password);
    await Promise.all([
      on.waitForURL(url => url.href === chat, { timeout: 15_000 }),
      on.locator('form[action="/password/set"] button[type="submit"]').click(),
    ]);
    for (const [width, height] of [[1440, 900], [390, 844]]) for (const colorScheme of ["light", "dark"]) {
      const reducedMotion = width === 1440 && colorScheme === "light" ? "no-preference" : "reduce";
      const viewport = { width, height };
      const prefix = "canvas-" + width + "-" + colorScheme + "-";
      const capture = name => screen(on, prefix + name);
      await on.setViewportSize(viewport);
      await on.emulateMedia({ colorScheme, reducedMotion });
      write(edited);
      await on.goto(chat);
      await waitFor(opener, "the attached Page", { seen: () => saysNow(on) });
      const box = on.locator("#direct-chat-reply");
      await box.fill(draft);
      const scroll = on.locator("[data-direct-chat-scroll-body]");
      await settle(on);
      await scroll.evaluate(el => { el.scrollTop = el.scrollHeight - el.clientHeight - 16; });
      await waitFor(on.locator("[data-jump-latest]"), "scrolled away from the end");
      await capture("draft");
      const before = await scroll.evaluate(el => el.scrollTop);
      const open = async inPlace => {
        // In place: tapped where it shows, as a person would (a locator click first scrolls a half-covered button into view).
        const at = inPlace ? await opener.boundingBox() : null;
        await (at ? on.mouse.click(at.x + 16, at.y + 6) : opener.click());
        await waitFor(pane.getByText(/^Customers can verify their savings/), "the page and its context");
      };
      await open(true);
      await capture("preview");
      await button(pane, "C").click();
      await waitFor(pane.getByText("Show the receipt after payment."), "option C");
      await capture("receipt");
      await button(pane, "B").click();
      await waitFor(pane.getByText("each saving", { exact: true }), "option B");
      if (await pane.getByText("Show the receipt after payment.").count()) throw new Error("Two options shown");
      await capture("breakdown");
      for (const [label, expectedItem] of [["Build", "Check receipt discounts"], ["Project checks", "Checks passed"],
        ["Cart diff", "cart"], ["Pull request", "example/shop #17"], ["Orders", "orders"], ["Empty file", "receipt"],
        ["Later checks", "Checks failed"], ["Older build", "This item is unavailable."]]) {
        const link = button(pane, label);
        await link.scrollIntoViewIfNeeded();
        if (await link.evaluate(el => el.offsetHeight < 44 || el.offsetWidth < 44)) throw Error("Small evidence target");
        const top = await pane.locator(".cv-body").evaluate(el => el.scrollTop);
        const pointer = label === "Cart diff";
        if (pointer) await link.click();
        else await link.press("Enter");
        const result = pane.locator(".cv-back");
        await waitFor(result.getByText(expectedItem, { exact: true }), "open " + label);
        const back = button(result, "Back to page");
        if (!await back.evaluate((el, mouse) => {
          const title = el.nextElementSibling, box = el.getBoundingClientRect(), other = title.getBoundingClientRect();
          return document.activeElement === el && el.matches(":focus-visible") !== mouse && box.height >= 44 &&
            box.right < other.left && Math.abs(box.top + box.height / 2 - other.top - other.height / 2) < 2 &&
            title.clientWidth >= title.scrollWidth;
        }, pointer)) throw Error("Evidence header lost focus or crowded its title");
        if (label !== "Older build") {
          if (await result.locator(".cv-title").evaluate(el => getComputedStyle(el, "::first-letter").textTransform !== "none")) {
            throw Error("Evidence name was recased");
          }
          if (/diff --git|--- a\/|\+\+\+ b\/|index [0-9a-f]+\.\.|[a-f0-9]{40}|T\d\d:\d\d:\d\d/.test(await result.textContent())) {
            throw Error("Raw evidence metadata");
          }
          if (await result.locator("details").evaluate(el => el.open)) throw Error("Commit shown before opening Details");
        }
        if (label === "Build") {
          await waitFor(result.getByText("Build finished"), "the build outcome");
          await waitFor(result.getByText(/ · 12 min$/), "local time and duration");
          const taskLink = result.getByRole("link", { name: "Open task" });
          if (await taskLink.getAttribute("href") !== "/t/receipt-evidence") throw Error("Wrong task");
          await result.locator("summary").click();
          await waitFor(result.locator("code", { hasText: /^aaaaaaa$/ }), "the short commit");
        }
        if (label.endsWith("checks")) {
          await waitFor(result.locator("code", { hasText: "npm test" }), "the check command");
          if (label === "Later checks") await waitFor(result.getByText("Exit code 2"), "the failing exit code");
          else if (await result.getByText(/Exit code/).count()) throw Error("Passed check showed an exit code");
        }
        if (label === "Cart diff") {
          await waitFor(result.locator(".cv-fold", { hasText: "@@ -1 +1 @@" }), "the hunk range");
          await waitFor(result.locator(".cv-removed", { hasText: "old" }), "the removed line");
          await waitFor(result.locator(".cv-added", { hasText: /\+discount/ }), "the saved diff");
        }
        if (label === "Empty file") await waitFor(result.getByText("No line changes to show."), "empty diff");
        if (label === "Orders") {
          await button(result, "Next part").click();
          await waitFor(result.locator(".cv-added", { hasText: "last receipt" }), "last saved line");
        }
        if (label === "Pull request") {
          await waitFor(result.getByText("Open", { exact: true }), "the recorded state");
          await waitFor(button(result, "Open on GitHub"), "the recorded pull request");
        }
        await capture("evidence-" + label.replaceAll(" ", "-"));
        await button(result, "Back to page").click();
        await result.waitFor({ state: "detached" });
        await until("focus returned to " + label, () => link.evaluate(el => el === document.activeElement));
        if (Math.abs(await pane.locator(".cv-body").evaluate(el => el.scrollTop) - top) > 1 ||
            await box.inputValue() !== draft || await button(pane, "B").getAttribute("aria-pressed") !== "true") {
          throw Error("Evidence lost the reading position, option or draft");
        }
      }
      await button(pane, "Changes").click();
      await waitFor(pane.locator(".cv-added", { hasText: "beside its item" }), "the new line");
      await waitFor(pane.locator(".cv-removed", { hasText: "List each discount." }), "the old line");
      const compareHistory = async (tab, panel, name) => {
        const more = button(panel, "More");
        const top = await panel.locator(".cv-body").evaluate(el => el.scrollTop);
        await more.click();
        await button(tab, "History").press("Enter");
        const history = panel.locator(".cv-back");
        const versions = history.getByLabel("From version", { exact: true });
        await waitFor(versions, "Page history");
        if (await versions.locator("option").count() !== 3) throw Error("Expected exactly three committed versions");
        await versions.selectOption({ index: 2 });
        await waitFor(history.locator(".cv-added", { hasText: "beside its item" }), "current file");
        if (name === "library-history" && await button(history, "Restore as draft").count()) throw Error("Read-only restore offered");
        await history.getByLabel("Compare with", { exact: true }).selectOption({ index: 2 });
        await waitFor(history.locator(".cv-removed", { hasText: "Receipt plan" }), "earlier title");
        await waitFor(history.locator(".cv-added", { hasText: "Show tax after discounts." }), "unselected option");
        if (await history.locator(".cv-pickers select").evaluateAll(nodes => nodes.some(el =>
          el.offsetHeight < 44 || el.getBoundingClientRect().right > innerWidth))) throw Error("History controls clipped");
        await screen(tab, prefix + name);
        if (name === "history") {
          await history.locator("summary").click();
          await waitFor(history.locator("code").first(), "full commit");
          git("commit", "--allow-empty", "-qm", "Review the receipt");
          await versions.selectOption({ index: 0 });
          await waitFor(history.getByText(/latest commit changed/), "outdated history");
          await screen(tab, prefix + "moved");
          await button(history, "Try again").click();
          await waitFor(history.locator(".cv-added", { hasText: "beside its item" }), "fresh comparison");
        }
        if (width === 390 && name === "history") {
          await versions.selectOption({ index: 2 });
          await versions.press("Escape");
          await waitFor(more, "the usable Canvas page after Escape from a version picker");
          await more.click();
          await waitFor(button(tab, "History"), "the reopened Canvas menu");
          await tab.keyboard.press("Escape");
        } else await button(panel, "Back to page").click();
        await history.waitFor({ state: "detached" });
        if (await panel.locator(".cv-body").evaluate(el => el.scrollTop) !== top) throw Error("History lost the page position");
      };
      await compareHistory(on, pane, "history");
      await capture("changes");
      if (width > 760) {
        await button(pane, "Focus").click();
        await waitFor(button(pane, "Exit focus"), "Focus");
        await capture("focus");
        await compareHistory(on, pane, "history-focus");
        await on.keyboard.press("Escape");
        await waitFor(button(pane, "Focus"), "the split again");
      } else {
        if (await pane.getAttribute("role") !== "dialog" || !await box.evaluate(el => !!el.closest("[inert]"))) throw new Error("Phone background reachable");
      }
      await on.goBack();
      await pane.waitFor({ state: "detached" });
      await capture("back");
      const kept = { thread: on.url() === chat, draft: await box.inputValue() === draft, scroll: await scroll.evaluate(el => el.scrollTop) - before,
        focus: await opener.evaluate(el => document.activeElement === el) };
      if (!kept.thread || !kept.draft || kept.scroll !== 0 || !kept.focus) throw new Error("Back lost its place: " + JSON.stringify(kept));
      await open();
      await button(pane, "B").click();
      await button(pane, "More").click();
      await capture("more");
      await on.getByRole("button", { name: /Copy link/ }).click();
      await waitFor(pane.getByText("Link copied."), "the copied address");
      const href = await on.evaluate(() => navigator.clipboard.readText());
      const url = new URL(href);
      if (url.origin !== install.base || url.pathname !== "/canvas/checkout" || !url.searchParams.get("project") ||
          url.searchParams.get("option") !== "B" || url.searchParams.size !== 2 || decodeURIComponent(href).includes(project)) throw new Error("Wrong Canvas link");
      await button(pane, "Changes").click();
      await waitFor(pane.locator(".cv-added"), "the comparison before editing");
      write(edited.replace("their savings.", "their savings before checkout."));
      const stale = on.waitForResponse(r => r.url().endsWith("/engine/canvas/pages/checkout") && r.status() === 409);
      await Promise.all([stale, button(pane, "Apply to thread").click()]);
      await waitFor(pane.getByText("This page changed. Check it and apply again."), "the stale choice");
      if (await box.inputValue() !== draft || !await pane.locator(".cv-added").count() || readFileSync(file, "utf8").includes("chosen_option")) throw new Error("Stale choice applied or comparison lost");
      await capture("stale");
      await button(pane, "Apply to thread").click();
      await until("the choice appended", async () => await box.inputValue() === expected);
      if (!readFileSync(file, "utf8").includes('chosen_option: "B"')) throw new Error("Choice not saved");
      await card.getByText("Chose B", { exact: true }).waitFor();
      await capture("applied");
      await open();
      await button(pane, "More").click();
      await button(on, "Send image to chat").click();
      await waitFor(on.locator("[data-composer-attachment]:not(.is-uploading)", { hasText: "checkout-B.png" }), "the attached PNG");
      if (await box.inputValue() !== expected || await on.locator("[data-turn]").count() !== 1) throw new Error("Image changed or sent the message");
      await capture("image");
      write(edited);
      const guest = await w.browser.newContext({ viewport, colorScheme, reducedMotion });
      try {
        const reader = await guest.newPage();
        monitor(reader);
        const response = await reader.goto(href);
        if (!response || /Checkout layout|Customers can verify|beside its item/.test(await response.text())) throw new Error("Signed-out page disclosed content");
        const back = new URL(reader.url()).searchParams.get("return");
        if (back !== url.pathname + url.search) throw new Error("Sign-in lost the project or option");
        await screen(reader, prefix + "sign-in");
        const previous = openedLink(install);
        await atLaptopTerminal(install, ["open", "--web"], prefix + "open", async () => {
          const link = await until("a new sign-in link", async () => {
            const now = openedLink(install);
            return now && now !== previous ? now : null;
          });
          await reader.goto(link);
        });
        await reader.goto(new URL(back, install.base).href);
        const library = reader.locator('[data-canvas-pane][data-library]');
        await waitFor(library.locator('button[aria-pressed=true]', { hasText: /^B$/ }), "the shared option after sign-in");
        await waitFor(library.getByText("each saving", { exact: true }), "the shared preview");
        await screen(reader, prefix + "library");
        await compareHistory(reader, library, "library-history");
        const from = reader.url();
        await library.getByRole("link", { name: /^Open task/ }).click();
        await waitFor(reader.locator('[data-canvas-card="checkout"]'), "the task a Library page names");
        if (new URL(reader.url()).pathname !== "/t/" + encodeURIComponent(task)) throw new Error("Open task left the task");
        await reader.goto(from);
        // The laptop's link signs in without the password, so applying asks for it first.
        const unlock = library.getByRole("link", { name: "Sign in to apply" });
        await waitFor(unlock, "the way to apply");
        if (await library.getByRole("button", { name: /^Apply/ }).count()) throw new Error("Apply offered before the password");
        await screen(reader, prefix + "library-sign-in");
        await unlock.click();
        await reader.locator("#login-name").fill(freshRows(install.db, "SELECT owner FROM direct_chat_thread")[0].owner);
        await reader.locator("#login-password").fill(password);
        await reader.keyboard.press("Enter");
        await waitFor(library, "the same page once signed in", { seen: () => saysNow(reader) });
        await waitFor(library.locator('button[aria-pressed=true]', { hasText: /^B$/ }), "the same option once signed in");
        await library.getByRole("button", { name: /^Apply/ }).click();
        await reader.getByRole("button", { name: /^Task ·/ }).click();
        await until("the line in the task's message box", async () => (await reader.locator("#task-message").inputValue().catch(() => "")) === expected.slice(draft.length + 1));
      } finally { await guest.close(); }

      write(edited);
      await on.goto(install.base + "/t/" + encodeURIComponent(task));
      await waitFor(opener, "the task card", { seen: () => saysNow(on) });
      const taskBox = on.locator("#task-message");
      if (!await taskBox.isVisible()) await button(on, "Activity").click();
      await taskBox.fill(draft);
      await button(on, "Close activity").click();
      await capture("task");
      await open();
      await button(pane, "B").click();
      await button(pane, "Changes").click();
      await waitFor(pane.locator(".cv-added"), "the task comparison");
      await capture("task-changes");
      await compareHistory(on, pane, "task-history");
      await button(pane, "Apply to task").click();
      await until("Activity with the task draft", async () => await taskBox.isVisible() && await taskBox.inputValue() === expected);
      if (!readFileSync(file, "utf8").includes('chosen_option: "B"')) throw new Error("Task choice not saved");
      await capture("task-applied");
      await button(on, "Close activity").click();

      const note = edited.slice(0, edited.indexOf("Keep the discount")).replace("ab-decision", "note");
      write(note);
      await on.reload();
      await opener.click();
      await waitFor(pane.getByText("Nothing written yet."), "an empty page");
      await capture("empty");
      await button(pane, width > 760 ? "Close" : "Done").click();
      await pane.waitFor({ state: "detached" });
      write(note + "## Receipt details\n\n" + orders.join("\n\n").repeat(12));
      await opener.click();
      await waitFor(pane.getByRole("heading", { name: "Receipt details" }), "the long document");
      await capture("long");
      const paper = pane.locator(".cv-body");
      const position = await paper.evaluate(el => el.scrollTop = Math.floor(el.scrollHeight / 2));
      await button(pane, "More").click();
      await button(on, "History").click();
      const history = pane.locator(".cv-back");
      await button(history, "Next").click();
      await waitFor(history.getByText(/^301–/), "next section of the large diff");
      // The task changes behind the Page and is drawn again. The comparison stays where the person left it.
      const renamed = "Compare discounts at checkout, " + width + " " + colorScheme;
      const live = openStore(install.db);
      try { live.handle.prepare("UPDATE task SET title = ? WHERE id = ?").run(renamed, task); } finally { live.close(); }
      await on.locator("[data-task-page]").getByText(renamed, { exact: true }).first().waitFor({ state: "attached" });
      await settle(on);
      const place = await history.getByText(/^\d+–\d+ of \d+$/).innerText();
      if (!place.startsWith("301–")) throw new Error("A live update moved the large diff to " + place);
      await capture("history-long");
      await button(history, "Back to page").click();
      await history.waitFor({ state: "detached" });
      if (Math.abs(await paper.evaluate(el => el.scrollTop) - position) > 1) throw Error("History lost the long Page position");
      for (const [state, words] of [["list", "No earlier version"], ["unreadable", "Couldn’t read history"]]) {
        await on.route("**/engine/canvas/pages/checkout?*history=list", route =>
          route.fulfill({ json: { state, entries: [], limited: false } }), { times: 1 });
        await button(pane, "More").click();
        await button(on, "History").click();
        await waitFor(history.getByText(words, { exact: false }), state);
        await capture("history-" + state);
        if (state === "unreadable") {
          await button(history, "Try again").click();
          await waitFor(button(history, "Next"), "recovered history");
        }
        await button(history, "Back to page").click();
        await history.waitFor({ state: "detached" });
      }
      await button(pane, width > 760 ? "Close" : "Done").click();
      await pane.waitFor({ state: "detached" });
      await on.route("**/engine/canvas/pages/checkout?*", route => route.fulfill({ status: 200, body: "unreadable" }), { times: 1 });
      await opener.click();
      await waitFor(pane.getByText("Couldn’t read this page.", { exact: false }).first(), "a failed read");
      await capture("read-failed");
      await button(pane, "Try again").click();
      await waitFor(pane.getByRole("heading", { name: "Receipt details" }), "recovery after a failed read");
      await (await import("../test/page-restore.mjs")).restorePageDraft({ on, pane, button, capture, file, original, git });
      await (await import("../test/page-presentation.mjs")).presentPages({ on, file, url, button, capture, width, orders, build });
    }
    // Turbo mode's own line stays in the chat's header, and opens, with a Page beside it.
    await on.setViewportSize({ width: 1280, height: 800 });
    await watchHydration(on);
    await turnOnTurbo(on, install.base, password);
    await on.goto(chat);
    await waitFor(opener, "the attached Page with Turbo mode on", { seen: () => saysNow(on) });
    await opener.click();
    await waitFor(pane, "the Page beside the chat");
    await on.locator(".dc-turbo-line").click();
    const details = on.locator(".dc-turbo .dc-usage-pop");
    await waitFor(details, "Turbo mode's details beside the Page");
    const [left, right] = await Promise.all([details.boundingBox(), pane.boundingBox()]);
    if (left.x + left.width > right.x) throw new Error("Turbo mode's details are under the Page");
    await screen(on, "canvas-1280-turbo");
    if (failures.length) throw new Error(failures.join("\n"));
    return { thread, task, appearances: 4 };
  } finally {
    await context.close();
    await install.stop();
  }
});

/** One picker state at desktop and phone, light and dark: no sideways scroll at either size, then `check` at each; `at`
 * is scrolled into view for the picture (the sheet scrolls, not the page). */
async function pickerShots(on, name, { at = on.locator("[data-direct-chat-harness-picker]").first(), check = async () => {} } = {}) {
  for (const colorScheme of ["light", "dark"]) {
    await on.emulateMedia({ colorScheme });
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await on.setViewportSize({ width, height });
      await settle(on);
      const overflow = await on.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      if (overflow > 1) throw new Error(`${name} scrolls sideways by ${overflow}px at ${width} wide (${colorScheme})`);
      await check();
      await at.scrollIntoViewIfNeeded();
      await on.screenshot({ path: join(w.out, `direct-chat-${name}-${colorScheme}-${width}.png`), fullPage: true });
    }
  }
  await on.emulateMedia({ colorScheme: "light" });
  await on.setViewportSize({ width: 1440, height: 900 });
}

await journey("direct-chat", SCRIPTED, "Direct Chat ⇄ Terminal on the same session: switches to fake interactive Claude, types in terminal, switches back with draft preserved and both messages once and in order, handles permission prompt, and disables terminal on non-Claude chats", [], async () => {
  const distDir = dirname(w.bin);
  const { writeFakeClaudeBinary } = await import(pathToFileURL(join(distDir, "session-view.test-kit.js")).href);
  const dualShotDir = process.env.TOOLROLL_DUALUI_SHOTS || null;
  if (dualShotDir !== null) mkdirSync(dualShotDir, { recursive: true });
  let fakeConfigPath = null;
  const dualAgents = ({ bin, home }) => {
    const fake = writeFakeClaudeBinary(bin, { mode: "normal", replyDelayMs: 40 });
    fakeConfigPath = join(bin, "fake-claude-config.json");
    const dispatcher = join(bin, "fake-claude-dispatch.mjs");
    writeFileSync(dispatcher, `#!/usr/bin/env node
import { readSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
const argv = process.argv.slice(2);
if (argv.includes("--version") || argv.includes("-v")) {
  process.stdout.write("2.1.0 (Claude Code)\\n");
  process.exit(0);
}
if (argv[0] === "auth" && argv[1] === "status") {
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max", email: "alex@example.com" }) + "\\n");
  process.exit(0);
}
if (argv.includes("-p")) {
  const argAfter = flag => { const i = argv.indexOf(flag); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null; };
  const readPrompt = () => {
    const sep = argv.indexOf("--");
    if (sep >= 0 && sep + 1 < argv.length) return argv.slice(sep + 1).join(" ");
    const pIdx = argv.indexOf("-p");
    if (pIdx >= 0 && argv[pIdx + 1] && !argv[pIdx + 1].startsWith("-")) return argv[pIdx + 1];
    if (argv.includes("--input-format")) {
      let seen = "";
      const chunk = Buffer.alloc(65536);
      for (;;) {
        let n = 0;
        try { n = readSync(0, chunk, 0, chunk.length, null); } catch (e) { if (e.code === "EAGAIN") continue; return ""; }
        if (n === 0) return "";
        seen += chunk.toString("utf8", 0, n);
        for (const line of seen.split("\\n").slice(0, -1)) {
          try {
            const frame = JSON.parse(line);
            if (frame.type !== "user") continue;
            const content = frame.message?.content;
            return typeof content === "string" ? content : (content ?? []).map(b => b.text ?? "").join("");
          } catch { /* not a frame */ }
        }
      }
    }
    try { return readFileSync(0, "utf8"); } catch { return ""; }
  };
  const rawPrompt = readPrompt();
  const prompt = rawPrompt.split("\\n").map(line => line.trim()).filter(Boolean).pop() ?? rawPrompt;
  const sessionId = argAfter("--resume") ?? argAfter("--session-id") ?? randomUUID();
  const reply = "Chat answer: " + prompt;
  const emit = obj => process.stdout.write(JSON.stringify(obj) + "\\n");
  emit({ type: "system", subtype: "init", session_id: sessionId, model: argAfter("--model") ?? "claude-sonnet-4-6" });
  emit({ type: "assistant", session_id: sessionId, message: { id: "msg-" + randomUUID(), role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: reply }], usage: { input_tokens: 40, output_tokens: 16 } } });
  emit({ type: "result", subtype: "success", is_error: false, session_id: sessionId, result: reply, total_cost_usd: 0.001, usage: { input_tokens: 40, output_tokens: 16 } });
  process.exit(0);
}
const child = spawnSync(${JSON.stringify(process.execPath)}, [${JSON.stringify(fake.scriptPath)}, ...argv], { stdio: "inherit" });
process.exit(child.status ?? 0);
`, { mode: 0o755 });
    writeFileSync(join(bin, "claude"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(dispatcher)} "$@"\n`, { mode: 0o755 });
    chmodSync(join(bin, "claude"), 0o755);

    const codexScript = join(bin, "fake-codex.mjs");
    writeFileSync(codexScript, `#!/usr/bin/env node
const argv = process.argv.slice(2);
if (argv.includes("--version") || argv.includes("-v")) { process.stdout.write("codex-cli 0.120.0\\n"); process.exit(0); }
if (argv[0] === "login" && argv[1] === "status") { process.stdout.write("Logged in using ChatGPT\\n"); process.exit(0); }
const sep = argv.indexOf("--");
const prompt = sep >= 0 && sep + 1 < argv.length ? argv[sep + 1] : "";
process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "codex-dual-1" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "Codex reply: " + prompt } }) + "\\n");
process.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 20, output_tokens: 10 } }) + "\\n");
`, { mode: 0o755 });
    writeFileSync(join(bin, "codex"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(codexScript)} "$@"\n`, { mode: 0o755 });
    chmodSync(join(bin, "codex"), 0o755);
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "models_cache.json"), JSON.stringify({ models: [
      { slug: "gpt-6.2-sol", display_name: "GPT-6.2 Sol", supported_reasoning_levels: ["low", "medium", "high"], default_reasoning_level: "high", context_window: 500_000 },
    ] }, null, 2));
  };
  const install = fresh.dualView = await freshInstall("dual-view", { claude: false, laptop: true, agents: dualAgents });
  const saveDualShot = async (on, stem, viewport = { width: 1440, height: 900 }) => {
    await on.setViewportSize(viewport);
    for (const colorScheme of ["light", "dark"]) {
      await on.emulateMedia({ colorScheme });
      await settle(on);
      const overflow = await on.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      if (overflow > 1) throw new Error(`${stem} (${colorScheme} ${viewport.width}) scrolls sideways by ${overflow}px`);
      const name = `${stem}-${colorScheme}.png`;
      await on.screenshot({ path: join(w.out, name) });
      if (dualShotDir !== null) await on.screenshot({ path: join(dualShotDir, name) });
    }
    await on.emulateMedia({ colorScheme: "light" });
    await on.setViewportSize({ width: 1440, height: 900 });
  };
  try {
    const context = await w.browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    const on = await context.newPage();
    w.openPages.push(on);
    on.on("pageerror", error => { if (!SKIPPED_FADE.test(String(error))) w.problems.push(`dual-view on ${on.url()}: ${String(error)}`); });
    await on.goto(install.link);
    await on.goto(`${install.base}/welcome`);
    await waitFor(on.locator("[data-welcome]"), "the welcome", { timeoutMs: 30_000, seen: () => saysNow(on) });
    await until("Claude Code and Codex signed in", async () => {
      const ready = on.locator('[data-agent="claude"][data-state="signed-in"], [data-agent="codex"][data-state="signed-in"]');
      if (await ready.count() === 2) return true;
      const checkRes = await on.request.post(`${install.base}/engine/agents/check`, {
        form: { csrf: await csrfOf(on) },
        headers: await keyedHeaders(on, { accept: "application/json", origin: install.base }),
        maxRedirects: 0,
      });
      if (!checkRes.ok()) throw new Error(`Check again returned HTTP ${checkRes.status()}`);
      await on.reload();
      return await ready.count() === 2;
    }, { timeoutMs: 60_000, everyMs: 1000, seen: () => saysNow(on) });
    const use = on.locator('[data-agent="claude"] button', { hasText: "Use this one" });
    if (await use.count() > 0) await Promise.all([on.waitForNavigation(), use.click()]);
    await Promise.all([on.waitForNavigation(), on.locator('form[action="/welcome/sample"] button').click()]);
    await waitForSampleProject(on);

    // 1. Start a Claude Direct Chat with message 1.
    const msg1 = "Check the discount helper";
    const msg2 = "Add a note from terminal";
    await on.goto(`${install.base}/direct-chats`);
    await waitFor(on.locator("#dc-agent-select"), "new chat picker", { timeoutMs: 30_000, seen: () => saysNow(on) });
    await on.selectOption("#dc-agent-select", "claude");
    await on.fill("#dc-new-prompt", msg1);
    await Promise.all([
      on.waitForURL(/\/direct-chats\/[0-9a-f]{32}$/, { timeout: 60_000 }),
      on.locator("[data-direct-chat-new-composer] button[type=submit]").click(),
    ]);
    const threadId = /\/direct-chats\/([0-9a-f]{32})$/.exec(on.url())[1];
    await until("Turn 1 answer in Chat", async () => (await on.locator("[data-turn]", { hasText: `Chat answer: ${msg1}` }).count()) > 0, { timeoutMs: 60_000, everyMs: 300, seen: () => saysNow(on) });

    // Wait for sessionView segmented control to hydrate with Terminal enabled.
    const switchWrap = on.locator("[data-direct-chat-view-switch]");
    const chatSeg = switchWrap.locator("button", { hasText: "Chat" });
    const termSeg = switchWrap.locator("button", { hasText: "Terminal" });
    await until("Chat / Terminal switch enabled", async () => (await termSeg.count()) > 0 && await termSeg.isEnabled(), { timeoutMs: 15_000, everyMs: 200, seen: () => saysNow(on) });

    // Type a half-written draft that must survive switching to Terminal and back.
    const draftText = "Half-written note kept across switch";
    await on.fill("#direct-chat-reply", draftText);

    // 2. Switch to Terminal on the SAME session.
    await termSeg.click();
    const termPane = on.locator("[data-direct-chat-terminal]");
    await waitFor(termPane, "embedded Direct Chat terminal", { timeoutMs: 30_000, seen: () => saysNow(on) });
    await until("fake interactive Claude running in terminal", async () => {
      const stateRes = await on.request.get(`${install.base}/term/state?thread=${threadId}`, { headers: { accept: "application/json" } });
      const body = await stateRes.json().catch(() => null);
      if (body?.sessionView?.open !== true) return false;
      const connected = await termPane.locator("[data-direct-chat-terminal-status]").innerText().catch(() => "");
      return /Live|Running/.test(connected);
    }, { timeoutMs: 30_000, everyMs: 250, seen: () => saysNow(on) });
    // Let xterm render the initial fake Claude prompt before typing.
    await until("xterm helper textarea mounted", async () => (await termPane.locator(".xterm-helper-textarea").count()) > 0, { timeoutMs: 15_000, everyMs: 150 });
    await saveDualShot(on, "web-terminal");
    await saveDualShot(on, "web-terminal-phone", { width: 390, height: 844 });

    // 3. Type message 2 directly in the terminal.
    await termPane.locator("[data-direct-chat-terminal-screen]").click();
    await on.keyboard.type(msg2);
    await on.keyboard.press("Enter");

    // Wait for fake interactive Claude to record turn 2 into the Direct Chat transcript.
    await until("Turn 2 ingested from terminal", async () => {
      const detailRes = await on.request.get(`${install.base}/engine/direct-chats/${threadId}`, { headers: { accept: "application/json" } });
      const detail = await detailRes.json().catch(() => null);
      const turns = detail?.turns ?? [];
      return turns.some(t => t.userPrompt === msg2 && typeof t.assistantText === "string" && t.assistantText.includes(`Echo(1): ${msg2}`));
    }, { timeoutMs: 30_000, everyMs: 250 });

    // 4. Switch back to Chat: draft preserved, terminal still open, BOTH messages once and in order.
    await chatSeg.click();
    await waitFor(on.locator("[data-direct-chat-chat-pane]"), "Chat pane back", { timeoutMs: 10_000 });
    if (await on.inputValue("#direct-chat-reply") !== draftText) {
      throw new Error(`Half-written draft lost on switch back: got ${JSON.stringify(await on.inputValue("#direct-chat-reply"))}`);
    }
    const afterBackState = await (await on.request.get(`${install.base}/term/state?thread=${threadId}`, { headers: { accept: "application/json" } })).json();
    if (afterBackState?.sessionView?.open !== true) {
      throw new Error(`Switching back to Chat ended the terminal: ${JSON.stringify(afterBackState?.sessionView)}`);
    }
    await until("Both turns and the terminal's answer rendered in Chat", async () => (await on.locator("[data-turn]").count()) === 2 &&
      (await on.locator("[data-turn]").last().innerText()).includes(`Echo(1): ${msg2}`), { timeoutMs: 15_000, everyMs: 200, seen: () => saysNow(on) });
    const renderedPrompts = await on.locator("[data-turn]").evaluateAll(nodes => nodes.map(n => n.textContent ?? ""));
    const msg1Matches = renderedPrompts.filter(t => t.includes(msg1)).length;
    const msg2Matches = renderedPrompts.filter(t => t.includes(msg2)).length;
    if (msg1Matches !== 1 || msg2Matches !== 1) {
      throw new Error(`Expected each message once (got msg1=${msg1Matches}, msg2=${msg2Matches}): ${JSON.stringify(renderedPrompts)}`);
    }
    if (!renderedPrompts[0].includes(msg1) || !renderedPrompts[1].includes(msg2) || !renderedPrompts[1].includes(`Echo(1): ${msg2}`)) {
      throw new Error(`Messages out of order: ${JSON.stringify(renderedPrompts)}`);
    }
    await saveDualShot(on, "web-chat");
    await saveDualShot(on, "web-chat-phone", { width: 390, height: 844 });

    // 5. Instant return to Terminal and explicit End terminal act.
    await termSeg.click();
    await waitFor(termPane, "instant return to Terminal", { timeoutMs: 5_000 });
    await termPane.locator("[data-direct-chat-end-terminal]").click();
    await on.locator('[role="dialog"] button, .k-pop button', { hasText: "End terminal" }).first().click();
    await until("terminal ended cleanly", async () => {
      const st = await (await on.request.get(`${install.base}/term/state?thread=${threadId}`, { headers: { accept: "application/json" } })).json().catch(() => null);
      return st?.sessionView?.open === false;
    }, { timeoutMs: 15_000, everyMs: 200 });

    // 6. pendingPrompt: permission prompt in terminal -> row in Chat ("Answer in terminal") + "Needs you" in chat list.
    writeFileSync(fakeConfigPath, JSON.stringify({ mode: "permission", editFile: null, toolCall: null, secretReply: null, probePaths: null, replyDelayMs: 40 }), { mode: 0o644 });
    await termSeg.click();
    await until("pendingPrompt detected by engine", async () => {
      const st = await (await on.request.get(`${install.base}/term/state?thread=${threadId}`, { headers: { accept: "application/json" } })).json().catch(() => null);
      return st?.sessionView?.pendingPrompt?.kind === "permission";
    }, { timeoutMs: 30_000, everyMs: 250 });
    await chatSeg.click();
    const promptRow = on.locator('[data-direct-chat-pending-prompt="permission"]');
    await waitFor(promptRow, "pendingPrompt row in Chat", { timeoutMs: 10_000, seen: () => saysNow(on) });
    const promptText = await promptRow.innerText();
    if (!promptText.includes("asking for permission") || !promptText.includes("Answer in terminal")) {
      throw new Error(`Unexpected pendingPrompt row text: ${promptText}`);
    }
    if ((await promptRow.locator("button").count()) !== 1) {
      throw new Error(`pendingPrompt row must have only "Answer in terminal", found ${await promptRow.locator("button").count()} buttons`);
    }
    await saveDualShot(on, "web-pending-prompt");
    await saveDualShot(on, "web-pending-prompt-phone", { width: 390, height: 844 });

    // Verify the chat list also shows Needs you for this chat.
    const listPage = await context.newPage();
    w.openPages.push(listPage);
    await listPage.goto(`${install.base}/direct-chats`);
    await until("chat list shows Needs you", async () => {
      const row = listPage.locator(`[data-direct-chat="${threadId}"]`);
      if (await row.count() === 0) return false;
      return (await row.innerText()).includes("Needs you");
    }, { timeoutMs: 15_000, everyMs: 250 });
    await saveDualShot(listPage, "web-list-needs-you");
    await saveDualShot(listPage, "web-list-needs-you-phone", { width: 390, height: 844 });
    await listPage.close();

    // Click "Answer in terminal", press "1" inside terminal, switch back, and confirm pendingPrompt clears.
    await promptRow.locator("button", { hasText: "Answer in terminal" }).click();
    await waitFor(termPane, "switched to terminal to answer", { timeoutMs: 5_000 });
    await termPane.locator("[data-direct-chat-terminal-screen]").click();
    await on.keyboard.type("1");
    await until("pendingPrompt cleared after answering in terminal", async () => {
      const st = await (await on.request.get(`${install.base}/term/state?thread=${threadId}`, { headers: { accept: "application/json" } })).json().catch(() => null);
      return st?.sessionView?.pendingPrompt === null || st?.sessionView?.pendingPrompt === undefined;
    }, { timeoutMs: 15_000, everyMs: 250 });
    await chatSeg.click();
    await until("pendingPrompt banner removed from Chat", async () => (await promptRow.count()) === 0, { timeoutMs: 10_000, everyMs: 200 });

    // 7. Non-Claude (Codex) chat: Terminal segment is disabled with the engine's own reason as help text.
    await on.goto(`${install.base}/direct-chats`);
    await waitFor(on.locator("#dc-agent-select"), "new chat picker for codex", { timeoutMs: 20_000 });
    await on.selectOption("#dc-agent-select", "codex");
    await on.fill("#dc-new-prompt", "Summarize the readme");
    await Promise.all([
      on.waitForURL(/\/direct-chats\/[0-9a-f]{32}$/, { timeout: 60_000 }),
      on.locator("[data-direct-chat-new-composer] button[type=submit]").click(),
    ]);
    await until("Codex terminal segment disabled with engine reason", async () => {
      const btn = on.locator("[data-direct-chat-view-switch] button", { hasText: "Terminal" });
      if (await btn.count() === 0) return false;
      const disabled = await btn.isDisabled();
      const title = await btn.getAttribute("title");
      return disabled && typeof title === "string" && title.includes("Codex");
    }, { timeoutMs: 20_000, everyMs: 250, seen: () => saysNow(on) });

    return { threadId, turns: 2 };
  } finally {
    await install.stop();
  }
});

// ------------------------------------------------------------------ live-adoption update (c6-update-journey)

await journey("update", SCRIPTED, "Update with live run adoption: updates a scratch install while two builds run, keeps the same agent PIDs running across the restart with the CLI and API in agreement, reconnects the console, then restores the previous version when the next one fails its health check", [], async () => {
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const distDir = dirname(w.bin);
  const { openStore } = await import(pathToFileURL(join(distDir, "store.js")).href);
  const { createDecisionServer } = await import(pathToFileURL(join(distDir, "serve.js")).href);
  const { resumeRuntimeUpdate, runtimeVersionAt, serviceTreePids, descendantsOf, workerAdoptedIfApplicable, PROVENANCE_ISSUER, PROVENANCE_REPOSITORY, PROVENANCE_WORKFLOW } = await import(pathToFileURL(join(distDir, "toolroll-update.js")).href);
  const { requestUpdate } = await import(pathToFileURL(join(distDir, "update-actions.js")).href);
  const { createUpdateEngineHandlers } = await import(pathToFileURL(join(distDir, "server", "engine-api.js")).href);
  // The production process-tree walk (pgrep -P), unmocked: what launchd's and systemd's servicePids run.
  const supervise = async (file, args) => {
    const ran = spawnSync(file, args, { encoding: "utf8", timeout: 10_000 });
    return { code: ran.status, stdout: ran.stdout ?? "" };
  };
  const { listRunHostRecords, readRunHostRecord } = await import(pathToFileURL(join(distDir, "run-host.js")).href);
  const { realProcessProbe } = await import(pathToFileURL(join(distDir, "runner-process.js")).href);
  const { updateAdmissionPaused } = await import(pathToFileURL(join(distDir, "update-gate.js")).href);
  const { REGISTRY } = await import(pathToFileURL(join(distDir, "releases.js")).href);
  const { saveProjectConcurrency } = await import(pathToFileURL(join(distDir, "project-concurrency.js")).href);

  const VERSION_A = "0.9.140";
  const VERSION_B = "0.9.999";
  const PASSWORD = "quick-update-pass-1";
  const root = realpathSync(makeTempRoot("tr-qu-", { keep: flag("--keep") }));
  ownRoot(root);
  const home = join(root, "home"), shop = join(root, "shop"), stateDir = join(root, "state"), pool = join(root, "worktrees"), evidenceDir = join(root, "evidence"), bin = join(root, "bin");
  for (const dir of [home, shop, stateDir, pool, evidenceDir, bin]) mkdirSync(dir, { recursive: true });
  const dbFile = join(stateDir, "orders.db");

  // Stage a runnable Toolroll runtime copy whose PACKAGE_VERSION reports `ver` while reusing the built dist/.
  const repoRoot = dirname(distDir);
  const stageRuntime = (targetRoot, ver, notes = []) => {
    const pkgDir = join(targetRoot, "node_modules", "toolroll");
    const targetDist = join(pkgDir, "dist");
    mkdirSync(targetDist, { recursive: true });
    symlinkSync(join(repoRoot, "node_modules"), join(targetRoot, "node_modules", ".linked-deps"));
    for (const entry of readdirSync(join(repoRoot, "node_modules"))) {
      if (entry === "toolroll") continue;
      const dest = join(targetRoot, "node_modules", entry);
      if (!existsSync(dest)) symlinkSync(join(repoRoot, "node_modules", entry), dest);
    }
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "toolroll", version: ver, type: "module", bin: { toolroll: "./dist/bin.js" } }, null, 2));
    writeFileSync(join(pkgDir, "CHANGELOG.md"), `# Changelog\n\n## ${ver} — 2026-12-06\n\n${notes.map(n => `- **${n}.** Details.`).join("\n\n")}\n`);
    cpSync(distDir, targetDist, { recursive: true });
    writeFileSync(join(targetDist, "version.js"), `export const PACKAGE_VERSION = ${JSON.stringify(ver)};\n`);
    writeFileSync(join(targetDist, "capabilities.json"), JSON.stringify({ v: 1, adoptRunHost: true, custodyReceipts: true, runHostProtocol: [1] }, null, 2) + "\n");
    chmodSync(join(targetDist, "bin.js"), 0o755);
    return targetDist;
  };

  const runtimeARoot = join(root, "runtime-a");
  const distA = stageRuntime(runtimeARoot, VERSION_A);
  const toolrollLink = join(bin, "toolroll");
  symlinkSync(join(distA, "bin.js"), toolrollLink);
  const unitPath = join(root, "com.toolroll.browser.plist");
  writeFileSync(unitPath, `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>ProgramArguments</key><array><string>${distA}/controller-service.js</string><string>${distA}/bin.js</string></array><key>ProcessType</key><string>Interactive</string></dict></plist>`);

  // Isolated environment: never touches the user's real HOME, PATH or credentials.
  const computer = isolatedEnvironment({ root });
  const env = { ...computer.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), TOOLROLL_NO_PLAN_PROBE: "1", STANDING_ORDERS_NO_PLAN_PROBE: "1", TOOLROLL_NO_UPDATE_CHECK: "1", NODE_OPTIONS: "" };

  // Scripted Claude CLI stand-in:
  // Emits stream-json init, writes partial work file src/<name>.js, records its OS PID, and waits in the SAME
  // process for releaseFlag (created after the update completes and the new worker adopts the run host).
  // Then writes test/<name>.test.js + valid handoff and exits 0 — proving the exact same build process survived.
  const claudeLog = join(root, "claude-calls.jsonl");
  // One release flag per build (alpha, beta: the main case; gamma, delta: the rollback sub-case).
  const releaseFlagOf = name => join(root, `release-${name}.flag`);
  // Also into the build's own checkout (git-ignored): on Linux the fence's private /tmp hides the shared flag.
  const releaseBuild = name => {
    writeFileSync(releaseFlagOf(name), "go\n");
    try {
      for (const one of queryScratch(`SELECT r.worktree FROM run r JOIN task_ref tr ON tr.id = r.task_ref WHERE tr.external_id = 'build-${name}' AND r.role = 'builder' AND r.outcome IS NULL AND r.worktree IS NOT NULL`)) {
        writeFileSync(join(String(one.worktree), ".journey-release.flag"), "go\n");
      }
    } catch { /* no database yet */ }
  };
  // A /bin/sh wrapper around the stand-in (see liveDirectChatAgents): a `#!` naming this Node is refused on a CI runner.
  writeFileSync(join(bin, "claude-stand-in.cjs"), `const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
// Which process this is, across pid namespaces (on Linux the fence gives the agent its own, where it is pid 2).
const instance = require("node:crypto").randomUUID();
const args = process.argv.slice(2);
if (args.includes("--version")) { process.stdout.write("2.1.290 (Claude Code)\\n"); process.exit(0); }
const inputStream = args.includes("--input-format");
const logFile = ${JSON.stringify(claudeLog)};
const flagDir = ${JSON.stringify(root)};
// Also into its own checkout (git-ignored): on Linux the fence gives the agent a private /tmp, so the shared log
// outside the checkout never reaches the journey there.
const record = (entry) => { const line = JSON.stringify(entry) + "\\n"; try { fs.appendFileSync(logFile, line); } catch {} try { fs.appendFileSync(path.join(process.cwd(), ".journey-events.jsonl"), line); } catch {} };

async function readBrief() {
  if (inputStream) {
    const rl = readline.createInterface({ input: process.stdin });
    for await (const line of rl) {
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.type === "user") {
          const c = msg.message?.content;
          if (typeof c === "string") return c;
          if (Array.isArray(c)) return c.map(p => p.text || "").join("\\n");
        }
      } catch {}
    }
    return "";
  }
  const pIdx = args.indexOf("-p");
  return pIdx >= 0 && args[pIdx + 1] ? args[pIdx + 1] : fs.readFileSync(0, "utf8");
}

(async () => {
  record({ at: new Date().toISOString(), phase: "launched", pid: process.pid, instance, cwd: process.cwd() });
  const brief = await readBrief();
  const name = (brief.match(/build-(alpha|beta|gamma|delta)/i) || [null, "beta"])[1].toLowerCase();
  const isAlpha = name === "alpha";
  const taskId = "build-" + name;
  const releaseFlag = path.join(flagDir, "release-" + name + ".flag");
  const sessionId = "sess-" + taskId;
  const doneMatch = brief.match(/STANDING-ORDERS-DONE-[a-f0-9]+\\.json/);
  const doneFile = doneMatch ? doneMatch[0] : null;
  const role = doneFile ? "builder" : "reviewer";
  const srcFile = path.join(process.cwd(), "src", name + ".js");
  const testFile = path.join(process.cwd(), "test", name + ".test.js");
  record({ at: new Date().toISOString(), phase: "start", role, taskId, pid: process.pid, instance, cwd: process.cwd() });

  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: sessionId, model: "claude-sonnet-4-6" }) + "\\n");
  fs.mkdirSync(path.dirname(srcFile), { recursive: true });
  fs.writeFileSync(srcFile, "export const " + name + " = () => " + (isAlpha ? 1 : 2) + ";\\n");

  // Stay alive in the detached run host across the worker restart until releaseFlag appears (bounded safety ceiling).
  const maxWaitAt = Date.now() + 180_000;
  const poll = setInterval(() => {
    if (Date.now() >= maxWaitAt) { clearInterval(poll); process.exit(124); }
    if (!fs.existsSync(releaseFlag) && !fs.existsSync(path.join(process.cwd(), ".journey-release.flag"))) return;
    clearInterval(poll);
    fs.mkdirSync(path.dirname(testFile), { recursive: true });
    fs.writeFileSync(testFile, "import test from 'node:test';\\nimport assert from 'node:assert/strict';\\nimport { " + name + " } from '../src/" + name + ".js';\\ntest('" + name + "', () => assert.equal(" + name + "(), " + (isAlpha ? 1 : 2) + "));\\n");
    if (doneFile) {
      const tmp = doneFile + ".tmp";
      fs.writeFileSync(path.join(process.cwd(), tmp), JSON.stringify({ version: 2, status: "completed", conclusion: "Finished " + name + " in adopted process pid " + process.pid }));
      fs.renameSync(path.join(process.cwd(), tmp), path.join(process.cwd(), doneFile));
    }
    record({ at: new Date().toISOString(), phase: "finish", role, taskId, pid: process.pid, instance });
    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: sessionId, result: "Done", total_cost_usd: 0.01 }) + "\\n");
    process.exit(0);
  }, 50);
})();
`, { mode: 0o644 });
  writeFileSync(join(bin, "claude"), `#!/bin/sh\nexec ${shellWord(process.execPath)} ${shellWord(join(bin, "claude-stand-in.cjs"))} "$@"\n`, { mode: 0o755 });

  // Seed scratch git repo.
  writeFileSync(join(shop, "package.json"), JSON.stringify({ name: "shop", version: "1.0.0", type: "module", scripts: { test: "node --test" } }, null, 2) + "\n");
  mkdirSync(join(shop, "src")); mkdirSync(join(shop, "test"));
  writeFileSync(join(shop, "src/math.js"), "export const add = (a, b) => a + b;\n");
  writeFileSync(join(shop, ".gitignore"), ".journey-events.jsonl\n.journey-release.flag\n");
  writeFileSync(join(shop, "test/math.test.js"), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/math.js';\ntest('adds', () => assert.equal(add(2, 3), 5));\n");
  const git = (...args) => execFileSync("git", ["-C", shop, ...args], { stdio: "ignore", env: checkedEnv(env) });
  git("init", "-q", "-b", "main");
  // The project's own commit identity, as a person's git has one: a build's commit needs one, and a fresh Linux runner
  // has none to fall back on (macOS makes one up from the host name).
  git("config", "user.name", "Alex"); git("config", "user.email", "alex@example.invalid");
  git("add", "."); git("commit", "-qm", "Initial commit");

  const runCli = (argv, binPath = join(distA, "bin.js")) => JSON.parse(execFileSync(process.execPath, [binPath, ...argv, "--db", dbFile, "--json"], { encoding: "utf8", env: checkedEnv(env), timeout: 60_000 }));
  const authArgs = ["--as", "alex", "--token", PASSWORD];
  runCli(["approver", "add", "alex", "--password", PASSWORD]);
  if (insideFence()) runCli(["config", "unconfined-agents", "allow", ...authArgs]);
  const runner = runCli(["runner", "register", "worker", "--repo", shop, "--capacity", "2", ...authArgs]);
  const runnerTokenFile = join(stateDir, "runner-token");
  writeFileSync(runnerTokenFile, runner.token, { mode: 0o600 });
  for (const phase of ["build", "plan", "repair", "review"]) runCli(["config", "set", phase, "--provider", "claude", "--model", "sonnet", ...authArgs]);
  runCli(["verify", "set", "--repo", shop, "--command", "npm test", "--timeout-seconds", "60", "--yes", ...authArgs]);
  saveProjectConcurrency(dbFile, shop, 2);

  // Build signed Fulcio-shaped test provenance bundle (real checkProvenance verifies it; zero product checks weakened).
  const TARBALL = new TextEncoder().encode(`toolroll-${VERSION_B}-scratch-tarball`);
  const sha512 = bytes => createHash("sha512").update(bytes).digest();
  const der = (tag, ...parts) => { const body = Buffer.concat(parts), n = body.length; return Buffer.concat([Buffer.from([tag]), Buffer.from(n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff]), body]); };
  const seq = (...parts) => der(0x30, ...parts);
  const oid = dotted => { const [a, b, ...rest] = dotted.split(".").map(Number); const bytes = [a * 40 + b]; for (const n of rest) { const chunk = [n & 0x7f]; for (let v = n >> 7; v > 0; v >>= 7) chunk.unshift((v & 0x7f) | 0x80); bytes.push(...chunk); } return der(0x06, Buffer.from(bytes)); };
  const utf8 = text => der(0x0c, Buffer.from(text));
  const ext = (id, val) => seq(oid(id), der(0x04, val));
  const key = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const makeProvenance = (release = VERSION_B) => {
    const workflow = `${PROVENANCE_REPOSITORY}/${PROVENANCE_WORKFLOW}@refs/tags/v${release}`;
    const ecdsa = seq(oid("1.2.840.10045.4.3.2"));
    const tbs = seq(der(0xa0, der(0x02, Buffer.from([2]))), der(0x02, Buffer.from([1])), ecdsa,
      seq(der(0x31, seq(oid("2.5.4.3"), utf8("sigstore-intermediate")))), seq(der(0x17, Buffer.from("260101000000Z")), der(0x17, Buffer.from("360101000000Z"))), seq(),
      key.publicKey.export({ type: "spki", format: "der" }),
      der(0xa3, seq(ext("2.5.29.17", seq(der(0x86, Buffer.from(workflow)))), ext("1.3.6.1.4.1.57264.1.1", Buffer.from(PROVENANCE_ISSUER)), ext("1.3.6.1.4.1.57264.1.8", utf8(PROVENANCE_ISSUER)), ext("1.3.6.1.4.1.57264.1.9", utf8(workflow)), ext("1.3.6.1.4.1.57264.1.12", utf8(PROVENANCE_REPOSITORY)))));
    const cert = seq(tbs, ecdsa, der(0x03, Buffer.concat([Buffer.from([0]), signWith("sha256", tbs, key.privateKey)]))).toString("base64");
    const statement = { _type: "https://in-toto.io/Statement/v1", subject: [{ name: `pkg:npm/toolroll@${release}`, digest: { sha512: sha512(TARBALL).toString("hex") } }], predicateType: "https://slsa.dev/provenance/v1", predicate: { buildDefinition: { externalParameters: { workflow: { ref: `refs/tags/v${release}`, repository: PROVENANCE_REPOSITORY, path: PROVENANCE_WORKFLOW } } } } };
    const payload = Buffer.from(JSON.stringify(statement)), payloadType = "application/vnd.in-toto+json";
    const sig = signWith("sha256", Buffer.concat([Buffer.from(`DSSEv1 ${payloadType.length} ${payloadType} ${payload.length} `), payload]), key.privateKey).toString("base64");
    return { attestations: [{ predicateType: "https://slsa.dev/provenance/v1", bundle: { mediaType: "application/vnd.dev.sigstore.bundle.v0.3+json", verificationMaterial: { certificate: { rawBytes: cert }, tlogEntries: [] }, dsseEnvelope: { payloadType, payload: payload.toString("base64"), signatures: [{ keyid: "", sig }] } } }] };
  };

  // Managed scratch Console + Worker service (swapped from VERSION_A to VERSION_B on update).
  const port = await freePort();
  const scratchBase = `http://127.0.0.1:${port}`;
  let activeStore = null, activeServer = null, activeWorker = null, activeDist = distA, activeVersion = VERSION_A;
  let updatePromise = null, pausedDuringDownload = true, triggersDuringDownload = -1;
  const timings = { requestedAt: 0, downloadDoneAt: 0, stopStartAt: 0, cycleStopAt: 0, healthyAt: 0, adoptedReadyAt: 0 };

  // Its output goes to a file beside the report (as the kit's own worker's does), so nothing waits on a pipe and a
  // failure says what the worker said.
  let workerLogs = 0;
  const startWorker = (dist) => {
    const log = openSync(join(w.out, `scratch-worker-${++workerLogs}-${activeVersion}.log`), "w");
    const child = spawnOwned(`scratch-worker-${activeVersion}`, process.execPath, [
      join(dist, "bin.js"), "watch", "--runner", "worker", "--token-file", runnerTokenFile,
      "--repo", shop, "--pool", pool, "--db", dbFile, "--stop-grace", "1500", "--for", "600000",
      "--tick-every", "400", "--reconcile-every", "3000", "--bridge-every", "3600000",
    ], { env, stdio: ["ignore", log, log] });
    closeSync(log);
    return child;
  };
  const trackedHosts = new Map();
  const trackHost = (rec) => {
    if (rec && Number(rec.pid) > 1 && typeof rec.started === "string") {
      trackedHosts.set(Number(rec.pid), { pid: Number(rec.pid), started: rec.started });
    }
  };
  const cleanupScratchHosts = async () => {
    try { for (const rec of listRunHostRecords(stateDir)) trackHost(rec); } catch { /* ignore */ }
    const probe = realProcessProbe;
    const probeWorks = probe.start(process.pid) !== null;
    const stillMatches = (entry) => {
      if (probe.exists(entry.pid) === "absent") return false;
      if (!probeWorks) return true;
      const cur = probe.start(entry.pid);
      return cur !== null && cur === entry.started;
    };
    const killGroup = (pid, sig) => {
      try { process.kill(-pid, sig); } catch { try { process.kill(pid, sig); } catch { /* gone */ } }
    };
    const list = [...trackedHosts.values()];
    for (const entry of list) { if (stillMatches(entry)) killGroup(entry.pid, "SIGTERM"); }
    // guard: bound grace ceiling for detached run hosts during e2e teardown
    const graceEnd = Date.now() + 500;
    while (Date.now() < graceEnd && list.some(stillMatches)) await new Promise(r => setTimeout(r, 25));
    for (const entry of list) { if (stillMatches(entry)) killGroup(entry.pid, "SIGKILL"); }
    const claudeEvents = readClaudeEvents();
    const finishedPids = new Set(claudeEvents.filter(ev => ev.phase === "finish" && Number(ev.pid) > 1).map(ev => Number(ev.pid)));
    for (const ev of claudeEvents) {
      const pid = Number(ev.pid);
      if (ev.phase !== "start" || !(pid > 1) || finishedPids.has(pid)) continue;
      if (probe.exists(pid) === "absent") continue;
      if (probeWorks && ev.at) {
        const curStart = probe.start(pid);
        const evAtMs = Date.parse(String(ev.at));
        if (curStart !== null && Number.isFinite(evAtMs)) {
          const curStartMs = Date.parse(curStart);
          if (Number.isFinite(curStartMs) && curStartMs + 5_000 < evAtMs) continue;
        }
      }
      killGroup(pid, "SIGKILL");
    }
  };
  const stopWorker = async () => {
    const child = activeWorker;
    if (!child) return;
    activeWorker = null;
    if (child.exitCode === null) {
      await new Promise(resolve => {
        let settled = false;
        const finish = () => { if (settled) return; settled = true; clearTimeout(forceTimer); clearTimeout(capTimer); child.removeListener("exit", finish); resolve(); };
        child.once("exit", finish);
        // guard: bound worker shutdown ceiling so stopWorker never hangs e2e teardown
        const forceTimer = setTimeout(() => { try { process.kill(child.pid, "SIGKILL"); } catch { /* gone */ } }, 8_000);
        const capTimer = setTimeout(finish, 10_000);
        try { process.kill(child.pid, "SIGTERM"); } catch { finish(); }
      });
    }
  };
  const startConsole = async (ver, dist, launchFn) => {
    activeStore = openStore(dbFile);
    activeServer = createDecisionServer({
      store: activeStore, evidenceRoot: evidenceDir, configDir: stateDir,
      updates: { current: ver, dist, method: { kind: "npm", updateCommand: "toolroll update --yes" }, latest: async () => ({ version: VERSION_B }), launch: launchFn },
    });
    await new Promise(resolve => activeServer.listen(port, "127.0.0.1", resolve));
  };
  const stopConsole = async () => {
    const srv = activeServer, st = activeStore;
    activeServer = null; activeStore = null;
    if (srv) { srv.closeAllConnections?.(); await new Promise(resolve => srv.close(() => resolve())); }
    if (st) st.close();
  };

  const launchScratchUpdate = async ({ id }) => {
    timings.requestedAt = Date.now();
    updatePromise = resumeRuntimeUpdate(stateDir, scratchSystem, id);
  };
  const scratchSystem = {
    now: () => new Date(),
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    release: async version => ({ version, tarball: `${REGISTRY}/toolroll/-/toolroll-${version}.tgz`, integrity: `sha512-${sha512(TARBALL).toString("base64")}`, attestations: `${REGISTRY}/-/npm/v1/attestations/toolroll@${version}` }),
    download: async () => {
      // Prove work is NEVER paused and zero admission triggers exist during download (c2-no-pause).
      const checkDb = new DatabaseSync(dbFile, { readOnly: true });
      try {
        pausedDuringDownload = updateAdmissionPaused(checkDb);
        triggersDuringDownload = Number(checkDb.prepare("SELECT count(*) n FROM sqlite_master WHERE type='trigger' AND name GLOB 'so_*update_*'").get()?.n ?? 0);
      } finally { checkDb.close(); }
      await new Promise(resolve => setTimeout(resolve, 400));
      timings.downloadDoneAt = Date.now();
      return TARBALL;
    },
    attestations: async url => makeProvenance(String(url).match(/toolroll@([^/?#]+)$/)?.[1] ?? VERSION_B),
    sigstore: async () => {},
    install: async (runtimeDir, release) => stageRuntime(runtimeDir, release.version, ["Updates carry running builds over without stopping them", "Console reconnects automatically"]),
    rehearse: async (dist, copy) => {
      const mod = await import(pathToFileURL(join(dist, "store.js")).href);
      mod.openStore(copy).close();
    },
    commands: () => [toolrollLink],
    serviceUnit: () => unitPath,
    watchUnits: () => [],
    serviceLoaded: async () => activeWorker !== null || activeServer !== null,
    // The scratch service is its worker process (the console runs in this script): its real tree, walked by the
    // production serviceTreePids/descendantsOf with the live run hosts the update hands over left out. Not mocked.
    servicePids: async (_unit, keep) => activeWorker?.pid ? serviceTreePids(activeWorker.pid, supervise, keep) : [],
    descendants: pid => descendantsOf(pid, supervise),
    stopService: async () => {
      timings.stopStartAt = Date.now();
      if (!timings.cycleStopAt) timings.cycleStopAt = timings.stopStartAt;
      await stopWorker();
      await stopConsole();
    },
    restartService: async () => {
      // launchd starts whatever the unit names: the update switched it (or a restore put it back).
      const dist = readFileSync(unitPath, "utf8").match(/<string>([^<]+)\/controller-service\.js<\/string>/)?.[1];
      if (!dist) throw new Error("The scratch service's unit names no runtime");
      activeDist = dist;
      activeVersion = runtimeVersionAt(dist) ?? JSON.parse(readFileSync(join(dirname(dist), "package.json"), "utf8")).version;
      // Keep console briefly down (~1.6s) so browser visibly enters reconnecting before coming back up.
      await new Promise(resolve => setTimeout(resolve, 1600));
      await startConsole(activeVersion, activeDist, launchScratchUpdate);
      activeWorker = startWorker(activeDist);
    },
    processAlive: pid => { try { process.kill(pid, 0); return true; } catch { return false; } },
    healthTimeoutMs: 45_000,
    healthy: async j => {
      const ver = execFileSync(process.execPath, [join(j.to.dist, "bin.js"), "--version"], { encoding: "utf8", env: checkedEnv(env), timeout: 15_000 }).trim();
      if (ver !== j.to.version) return false;
      if (realpathSync(toolrollLink) !== realpathSync(join(j.to.dist, "bin.js"))) return false;
      const ans = await fetch(`${scratchBase}/login`, { redirect: "manual" }).catch(() => null);
      if (ans === null || ans.status >= 500) return false;
      // The rollback sub-case: this version fails its health check (after one build finished behind the gate).
      if (failHealthFor !== null && j.to.version === failHealthFor) return await failHealth(j);
      // The production adoption check, unmocked: a heartbeat and the aggregated adoption record after the stop.
      if (!workerAdoptedIfApplicable(j)) return false;
      timings.healthyAt = Date.now();
      return true;
    },
  };
  let failHealthFor = null;
  let failHealth = async () => false;

  const queryScratch = sqlText => {
    const db = new DatabaseSync(dbFile, { readOnly: true });
    try { return db.prepare(sqlText).all(); } finally { db.close(); }
  };
  // The fake's events: the shared log, and each builder checkout's own copy (see the fake's record); lines seen once are
  // kept, so a checkout removed after its build still counts.
  const seenClaudeLines = new Set();
  const readClaudeEvents = () => {
    const files = [claudeLog];
    try { for (const one of queryScratch("SELECT worktree FROM run WHERE role = 'builder' AND worktree IS NOT NULL")) files.push(join(String(one.worktree), ".journey-events.jsonl")); } catch { /* no database yet */ }
    for (const file of files) {
      if (!existsSync(file)) continue;
      for (const line of readFileSync(file, "utf8").split("\n")) if (line.trim() !== "") seenClaudeLines.add(line.trim());
    }
    return [...seenClaudeLines].map(line => JSON.parse(line)).sort((a, b) => String(a.at).localeCompare(String(b.at)));
  };

  // What the scratch install held when the journey failed, beside the report: named columns only (no credential, no
  // environment, no launch spec), each read on its own so one that fails costs only itself.
  const keepScratchState = () => {
    const kept = { at: new Date().toISOString(), worker: activeWorker === null ? null : { pid: activeWorker.pid, exitCode: activeWorker.exitCode, signal: activeWorker.signalCode } };
    const keep = (name, read) => { try { kept[name] = read(); } catch (error) { kept[name] = `couldn't read: ${error.message}`; } };
    for (const [name, columns] of [
      ["task", "id, state, created_at, updated_at"],
      ["task_ref", "id, external_id, assigned_runner, strikes, agent_provider, agent_model"],
      ["task_scope", "task_id, proposed_at, approved_at, approved_by, digest = approved_digest AS approval_current"],
      ["task_dispatch_state", "task_ref, state, dispatch_role, blocker_code, next_eval_at, updated_at"],
      ["dispatch_skip", "task_ref, reason, detail, first_seen, last_seen, ended_at, count"],
      ["hold", "task_ref, owner_kind, reason, until, held_at"],
      ["claim", "task_ref, lease_generation, runner, acquired_at, expires_at, heartbeat_at, released_at, released_by"],
      ["run", "id, task_ref, role, provider, model, phase, outcome, reason, started_at, provider_started_at, finished_at, branch, worktree, crash_recoveries"],
      ["run_process", "run, pid, process_group, observed_at, exited_at"],
      ["incident", "run, kind, created_at, resolved_at"],
      ["provider_readiness", "runner, provider, state, reason, observed_at"],
      ["worktree", "path, branch, runner, task_ref, leased_at, released_at, verified"],
      ["runner", "name, capacity, heartbeat_at, retired_at"],
      ["watch_lease", "runner, started_at, expires_at, heartbeat_at"],
      ["notification", "kind, subject, body, created_at, task_id"],
    ]) keep(name, () => queryScratch(`SELECT ${columns} FROM ${name}`));
    keep("hosts", () => listRunHostRecords(stateDir).map(({ runId, taskId, pid, started, role, phase, lastSeq, createdAt }) => ({ runId, taskId, pid, started, role, phase, lastSeq, createdAt, process: realProcessProbe.exists(pid) })));
    keep("agentEvents", readClaudeEvents);
    keep("files", () => queryScratch("SELECT id, worktree FROM run WHERE worktree IS NOT NULL").map(one => ({ run: one.id, files: existsSync(join(String(one.worktree), "src")) ? readdirSync(join(String(one.worktree), "src")) : null })));
    writeFileSync(join(w.out, "scratch-state.json"), JSON.stringify(kept, null, 2) + "\n");
  };

  // `toolroll update --status --json` (the linked command, whichever runtime it names now) beside GET /engine/update,
  // sampled throughout an update: both must report the same state. Async, so the updater in this process keeps going.
  const cliStatus = () => new Promise((resolve, reject) => execFile(process.execPath, [toolrollLink, "update", "--status", "--json", "--db", dbFile],
    { encoding: "utf8", env: checkedEnv(env), timeout: 30_000 }, (error, stdout) => { if (error) reject(error instanceof Error ? error : new Error(String(error))); else { try { resolve(JSON.parse(stdout)); } catch (bad) { reject(bad instanceof Error ? bad : new Error(String(bad))); } } }));
  let apiSource = "GET /engine/update";
  const apiStatus = async () => {
    const answered = await context.request.get(`${scratchBase}/engine/update`, { failOnStatusCode: false, timeout: 10_000 }).catch(() => null);
    if (answered !== null && answered.status() === 200) { apiSource = "GET /engine/update"; return await answered.json(); }
    if (answered !== null && answered.status() !== 404) return null;
    // Not routed on this console (or it is restarting): the same route's handler, on the same database.
    apiSource = "GET /engine/update handler";
    let sent = null;
    const response = { getHeader: () => undefined, writeHead: () => response, end: text => { sent = JSON.parse(String(text)); } };
    const handlers = createUpdateEngineHandlers({ store: { databaseFile: () => dbFile, isInstanceOperator: () => true }, clock: () => new Date(), checkRelease: async () => ({ problem: "offline" }), options: { updates: { current: activeVersion, dist: activeDist } }, authenticate: () => false });
    await handlers["engine.update"]({ url: new URL(`${scratchBase}/engine/update`), who: { name: "alex" }, response, posted: new URLSearchParams() });
    return sent;
  };
  const sameState = (a, b) => a !== null && b !== null && a.state === b.state && a.id === b.id && a.to === b.to;
  const parity = { samples: 0, mismatches: [], states: new Set() };
  const sampleParity = () => {
    let on = true;
    const done = (async () => {
      while (on) {
        try {
          // Bracket the slower CLI subprocess between two fast API reads so a state transition during CLI startup
          // (e.g. idle -> downloading -> restarting) is never misreported as disagreement, while any real mismatch
          // while the state is stationary is still caught.
          const apiBefore = await apiStatus();
          const cli = await cliStatus();
          const apiAfter = await apiStatus();
          if (apiAfter !== null) {
            if (sameState(cli, apiAfter) || sameState(cli, apiBefore)) {
              parity.samples++;
              parity.states.add(cli.state);
            } else if (sameState(apiBefore, apiAfter)) {
              parity.samples++;
              parity.states.add(cli.state);
              parity.mismatches.push({ cli: { state: cli.state, id: cli.id, to: cli.to }, api: { state: apiAfter.state, id: apiAfter.id, to: apiAfter.to } });
            }
          }
        } catch { /* the console or command is mid-restart: the next sample reads again */ }
        await new Promise(resolve => setTimeout(resolve, 400));
      }
    })();
    return async () => { on = false; await done; };
  };

  const context = await w.browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const on = await context.newPage();
  w.openPages.push(on);
  on.on("pageerror", error => { if (!SKIPPED_FADE.test(String(error))) w.problems.push(`update journey on ${on.url()}: ${String(error)}`); });

  try {
    await startConsole(VERSION_A, distA, launchScratchUpdate);
    activeWorker = startWorker(distA);

    // File and approve two concurrent tasks that will both be mid-edit in detached run hosts when the update starts.
    for (const [id, name] of [["build-alpha", "alpha"], ["build-beta", "beta"]]) {
      runCli(["task", "add", `Add ${name} helper`, "--id", id, "--repo", shop, ...authArgs]);
      runCli(["task", "scope", id, "--goal", `Add src/${name}.js and test/${name}.test.js for ${id}.`, "--acceptance", `${name} passes tests|check`, ...authArgs]);
      const shown = runCli(["task", "show", id]);
      runCli(["task", "approve", id, "--yes", "--digest", shown.scope.digest, "--terms", shown.approvalTerms, ...authArgs]);
    }

    // Wait until BOTH builds are actively running AND have written their partial work files to their worktrees.
    const runningBefore = await until("both fake builds running with partial files on disk", async () => {
      const runs = queryScratch("SELECT r.id, tr.external_id AS task_id, r.worktree, r.provider_started_at FROM run r JOIN task_ref tr ON tr.id = r.task_ref WHERE r.role = 'builder' AND r.outcome IS NULL ORDER BY tr.external_id");
      if (runs.length < 2) return null;
      const ready = runs.every(r => r.provider_started_at && r.worktree && existsSync(join(String(r.worktree), "src", `${String(r.task_id).replace("build-", "")}.js`)));
      return ready ? runs : null;
    }, { timeoutMs: 90_000, everyMs: 300, seen: () => JSON.stringify(queryScratch("SELECT tr.external_id AS task, t.state, r.id AS run, r.phase, r.provider_started_at AS agent_started, r.outcome, r.reason FROM task_ref tr JOIN task t ON t.id = tr.external_id LEFT JOIN run r ON r.task_ref = tr.id ORDER BY tr.external_id, r.id")) });

    const beforeHostPids = new Map();
    for (const r of runningBefore) {
      const rec = readRunHostRecord(stateDir, Number(r.id));
      if (!rec) throw new Error(`Expected detached run host record for run #${r.id} (${r.task_id})`);
      trackHost(rec);
      beforeHostPids.set(String(r.task_id), { runId: Number(r.id), hostPid: rec.pid });
    }
    const beforeAgentPids = new Map();
    for (const ev of readClaudeEvents()) {
      if (ev.phase === "start" && ev.role === "builder") beforeAgentPids.set(ev.taskId, ev.instance);
    }
    if (beforeAgentPids.size !== 2) throw new Error(`Expected 2 started agent PIDs before update, got ${JSON.stringify([...beforeAgentPids])}`);

    // Open Settings -> Updates in the real browser, sign in, check for updates, and click Update ONCE.
    // A laptop install opens signed in as its local owner (no sign-in form); otherwise sign in as alex.
    await on.goto(`${scratchBase}/login`);
    if (await on.locator('input[name="name"]').first().isVisible().catch(() => false)) {
      await on.fill('input[name="name"]', "alex");
      await on.fill('input[name="token"]', PASSWORD);
      await Promise.all([on.waitForNavigation(), on.locator('button[type="submit"]').first().click()]);
    }
    await on.goto(`${scratchBase}/settings/updates`);
    // Settings runs in the app: its forms may answer in place, so wait for what the click makes, not a page load.
    await on.locator('form[action="/settings/updates/check"] button[type="submit"]').click();
    await waitFor(on.locator("#updates-install-form"), "Update form with Update now selected", { timeoutMs: 15_000 });
    const checkedWhen = await on.locator('#updates-install-form input[name="when"]:checked').getAttribute("value");
    if (checkedWhen !== "now") throw new Error(`Expected Update now selected by default, got ${checkedWhen}`);

    // Click the primary Update button ONCE (no manual clicks or reloads after this!). The CLI and the API are sampled
    // side by side from here until the update ends.
    const stopSampling = sampleParity();
    timings.cycleStopAt = 0;
    if (await on.locator('#updates-install-form input[name="password"]').isVisible().catch(() => false)) await on.fill('#updates-install-form input[name="password"]', PASSWORD);
    await on.locator('#updates-install-form button[type="submit"]').click();
    // Updating takes a step-up: where the password isn't on the form, the confirm dialog asks for it.
    const confirmPop = on.getByRole("dialog", { name: "Confirm with your password" });
    if (await confirmPop.waitFor({ state: "visible", timeout: 3_000 }).then(() => true, () => false)) {
      await confirmPop.locator('input[type="password"]').first().fill(PASSWORD);
      await confirmPop.locator('[data-k-sconfirm]').click();
    }

    // Wait for the updater to finish (bounded ceiling so a stalled updater cannot hang the e2e run).
    await until("updater launched", () => updatePromise !== null, { timeoutMs: 15_000, everyMs: 100 });
    let updateTimer;
    const outcome = await Promise.race([
      Promise.resolve(updatePromise),
      // guard: bound total updater execution ceiling in scripted e2e
      new Promise((_, reject) => { updateTimer = setTimeout(() => reject(new Error("Updater did not finish within 120s")), 120_000); updateTimer.unref?.(); }),
    ]).finally(() => clearTimeout(updateTimer));
    await stopSampling();
    if (!outcome.ok || outcome.phase !== "complete") throw new Error(`Update failed: ${outcome.phase} — ${outcome.message}`);
    const distB = outcome.journal.to.dist;
    if (pausedDuringDownload || triggersDuringDownload !== 0) throw new Error(`Work was paused during download (paused=${pausedDuringDownload}, triggers=${triggersDuringDownload})`);
    if (readlinkSync(toolrollLink) !== join(outcome.journal.to.dist, "bin.js")) throw new Error("toolroll symlink did not switch to new version");

    const stopToHealthyMs = timings.healthyAt - timings.stopStartAt;
    if (stopToHealthyMs >= 120_000) throw new Error(`Restart window took ${stopToHealthyMs}ms (>= 120s)`);

    // Assert the console page reconnected BY ITSELF (no manual reload!) and shows VERSION_B.
    await until("console page to reconnect and show new version without manual reload", async () => {
      const text = await on.locator("body").innerText().catch(() => "");
      return text.includes(VERSION_B) && text.includes(`What’s new in ${VERSION_B}`);
    }, { timeoutMs: 30_000, everyMs: 300 });

    // Assert BOTH detached run hosts and their agent PIDs are STILL ALIVE after the switch to VERSION_B.
    for (const [taskId, info] of beforeHostPids.entries()) {
      try { process.kill(info.hostPid, 0); } catch { throw new Error(`Detached run host pid ${info.hostPid} for ${taskId} did not survive restart`); }
      // The agent is the host's child: seen from here, since its own pid may be in the fence's namespace.
      if ((await descendantsOf(info.hostPid, supervise)).length === 0) throw new Error(`The agent of run host ${info.hostPid} for ${taskId} did not survive restart`);
    }

    // Release both adopted builds so they finish on VERSION_B in their exact same OS processes!
    releaseBuild("alpha"); releaseBuild("beta");

    // What a wait that times out names: each build's task and runs, its host's exit record, and its release flag.
    const adoptedNow = () => {
      try {
        const tasks = queryScratch("SELECT id, state FROM task WHERE id LIKE 'build-%' ORDER BY id").map(t => `${t.id}=${t.state}`).join(" ");
        const runs = queryScratch("SELECT r.id, tr.external_id AS task, r.role, r.outcome, r.reason, r.worktree FROM run r JOIN task_ref tr ON tr.id = r.task_ref ORDER BY r.id")
          .map(r => `#${r.id} ${r.task} ${r.role} ${r.outcome ?? "open"}${r.reason ? `/${r.reason}` : ""}${r.worktree ? ` flag=${existsSync(join(String(r.worktree), ".journey-release.flag"))}` : ""}`).join("; ");
        const hosts = listRunHostRecords(stateDir).map(rec => `host#${rec.runId} pid ${rec.pid} exit=${existsSync(join(rec.hostDir, "exit.json"))}`).join("; ");
        return `${tasks} | ${runs} | ${hosts}`;
      } catch (error) { return String(error); }
    };
    await until("both adopted builds to finish as done", async () => {
      const tasks = queryScratch("SELECT id, state FROM task WHERE id IN ('build-alpha','build-beta') ORDER BY id");
      return tasks.length === 2 && tasks.every(t => t.state === "done");
    }, { timeoutMs: 120_000, everyMs: 400, seen: adoptedNow });
    timings.adoptedReadyAt = Date.now();

    const strikes = queryScratch("SELECT external_id, strikes FROM task_ref WHERE external_id IN ('build-alpha','build-beta') ORDER BY external_id");
    for (const s of strikes) if (Number(s.strikes) !== 0) throw new Error(`${s.external_id} took ${s.strikes} strike(s)`);
    const builtRuns = queryScratch("SELECT tr.external_id AS task_id, r.id, r.outcome, r.committed FROM run r JOIN task_ref tr ON tr.id = r.task_ref WHERE r.role = 'builder' AND r.outcome = 'built' ORDER BY tr.external_id");
    if (builtRuns.length !== 2) throw new Error(`Expected 2 built adopted runs, got ${JSON.stringify(builtRuns)}`);
    const finishEvents = readClaudeEvents().filter(ev => ev.phase === "finish" && ev.role === "builder");
    for (const r of builtRuns) {
      const before = beforeHostPids.get(String(r.task_id));
      if (Number(r.id) !== before.runId) throw new Error(`${r.task_id} finished as run #${r.id}, expected adopted run #${before.runId}`);
      const fin = finishEvents.find(ev => ev.taskId === r.task_id);
      if (!fin || fin.instance !== beforeAgentPids.get(String(r.task_id))) {
        throw new Error(`${r.task_id} finished in agent ${fin?.instance} (pid ${fin?.pid}), expected the surviving agent ${beforeAgentPids.get(String(r.task_id))}`);
      }
    }

    const mainParity = { samples: parity.samples, states: [...parity.states], mismatches: [...parity.mismatches] };
    if (mainParity.samples === 0) throw new Error("toolroll update --status --json and GET /engine/update were never both read during the update");
    if (mainParity.mismatches.length > 0) throw new Error(`toolroll update --status --json and ${apiSource} disagreed: ${JSON.stringify(mainParity.mismatches.slice(0, 3))}`);

    // ---- the rollback sub-case (c7-rollback): the next version fails its health check while one build finishes behind
    // its activation gate; the restored version closes out both builds, with 0 strikes, in their same processes.
    const VERSION_C = "1.0.0";
    for (const [id, name] of [["build-gamma", "gamma"], ["build-delta", "delta"]]) {
      runCli(["task", "add", `Add ${name} helper`, "--id", id, "--repo", shop, ...authArgs], toolrollLink);
      runCli(["task", "scope", id, "--goal", `Add src/${name}.js and test/${name}.test.js for ${id}.`, "--acceptance", `${name} passes tests|check`, ...authArgs], toolrollLink);
      const shown = runCli(["task", "show", id], toolrollLink);
      runCli(["task", "approve", id, "--yes", "--digest", shown.scope.digest, "--terms", shown.approvalTerms, ...authArgs], toolrollLink);
    }
    const runningRb = await until("gamma and delta running on the new version with partial files", async () => {
      const runs = queryScratch("SELECT r.id, tr.external_id AS task_id, r.worktree, r.provider_started_at FROM run r JOIN task_ref tr ON tr.id = r.task_ref WHERE r.role = 'builder' AND r.outcome IS NULL AND tr.external_id IN ('build-gamma','build-delta') ORDER BY tr.external_id");
      if (runs.length < 2) return null;
      return runs.every(r => r.provider_started_at && r.worktree && existsSync(join(String(r.worktree), "src", `${String(r.task_id).replace("build-", "")}.js`))) ? runs : null;
    }, { timeoutMs: 90_000, everyMs: 300 });
    const rbHosts = new Map();
    for (const r of runningRb) {
      const rec = readRunHostRecord(stateDir, Number(r.id));
      if (!rec) throw new Error(`Expected a detached run host record for run #${r.id} (${r.task_id})`);
      trackHost(rec);
      rbHosts.set(String(r.task_id), { runId: Number(r.id), hostPid: rec.pid, hostDir: rec.hostDir });
    }
    const rbAgents = new Map(readClaudeEvents().filter(ev => ev.phase === "start" && ev.role === "builder" && /gamma|delta/.test(ev.taskId)).map(ev => [ev.taskId, ev.instance]));
    if (rbAgents.size !== 2) throw new Error(`Expected gamma and delta agents started, got ${JSON.stringify([...rbAgents])}`);
    let gatedFinishAt = 0;
    failHealthFor = VERSION_C;
    failHealth = async () => {
      // Once: gamma's agent finishes while the new runtime runs behind its activation gate, and its host writes its exit
      // record. Then this version's health check fails, and the update restores the previous one.
      if (gatedFinishAt === 0) {
        releaseBuild("gamma");
        const gamma = rbHosts.get("build-gamma");
        await until("gamma's host to write its exit record behind the activation gate", () => existsSync(join(gamma.hostDir, "exit.json")), { timeoutMs: 30_000, everyMs: 200 });
        gatedFinishAt = Date.now();
      }
      return false;
    };
    parity.samples = 0; parity.mismatches.length = 0; parity.states.clear();
    timings.cycleStopAt = 0; timings.healthyAt = 0; updatePromise = null;
    const stopSamplingRb = sampleParity();
    const asked = await requestUpdate({ stateDir, databaseFile: dbFile, current: { version: activeVersion, dist: activeDist }, method: { kind: "npm", updateCommand: "toolroll update --yes" }, actor: "alex", now: new Date(), launch: launchScratchUpdate, release: null }, { when: "now", version: VERSION_C });
    if (!asked.ok) throw new Error(`The rollback sub-case's update did not start: ${asked.message}`);
    await until("updater launched (rollback sub-case)", () => updatePromise !== null, { timeoutMs: 15_000, everyMs: 100 });
    let rbTimer;
    const restored = await Promise.race([
      Promise.resolve(updatePromise),
      // guard: bound the failing update plus its restore in scripted e2e
      new Promise((_, reject) => { rbTimer = setTimeout(() => reject(new Error("The failing update did not restore within 180s")), 180_000); rbTimer.unref?.(); }),
    ]).finally(() => clearTimeout(rbTimer));
    await stopSamplingRb();
    if (restored.phase !== "restored") throw new Error(`Expected the failing update to restore ${VERSION_B}, got ${restored.phase}: ${restored.message}`);
    if (gatedFinishAt === 0) throw new Error("gamma never finished behind the activation gate");
    if (realpathSync(toolrollLink) !== realpathSync(join(distB, "bin.js")) || activeVersion !== VERSION_B) throw new Error(`Expected ${VERSION_B} restored, running ${activeVersion}`);
    const rbStopToHealthyMs = timings.healthyAt - timings.cycleStopAt;
    const delta = rbHosts.get("build-delta");
    try { process.kill(delta.hostPid, 0); } catch { throw new Error("delta's run host did not survive the failed update and its restore"); }
    if ((await descendantsOf(delta.hostPid, supervise)).length === 0) throw new Error("delta's agent did not survive the failed update and its restore");
    releaseBuild("delta");
    await until("the restored version to close out gamma (from its exit record) and finish delta, both done", async () => {
      const tasks = queryScratch("SELECT id, state FROM task WHERE id IN ('build-gamma','build-delta') ORDER BY id");
      return tasks.length === 2 && tasks.every(t => t.state === "done");
    }, { timeoutMs: 120_000, everyMs: 400 });
    for (const s of queryScratch("SELECT external_id, strikes FROM task_ref WHERE external_id IN ('build-gamma','build-delta')")) if (Number(s.strikes) !== 0) throw new Error(`${s.external_id} took ${s.strikes} strike(s) across the rollback`);
    const rbRuns = queryScratch("SELECT tr.external_id AS task_id, r.id FROM run r JOIN task_ref tr ON tr.id = r.task_ref WHERE r.role = 'builder' AND r.outcome = 'built' AND tr.external_id IN ('build-gamma','build-delta') ORDER BY tr.external_id");
    if (rbRuns.length !== 2 || rbRuns.some(r => Number(r.id) !== rbHosts.get(String(r.task_id)).runId)) throw new Error(`Expected gamma and delta built as their original runs, got ${JSON.stringify(rbRuns)}`);
    const rbFinishes = readClaudeEvents().filter(one => one.phase === "finish" && one.role === "builder" && /gamma|delta/.test(one.taskId));
    for (const r of rbRuns) {
      const taskId = String(r.task_id);
      const matches = rbFinishes.filter(one => one.taskId === taskId);
      if (matches.length !== 1 || matches[0].instance !== rbAgents.get(taskId)) {
        throw new Error(`${taskId} finished in builder agent(s) ${JSON.stringify(matches.map(one => one.instance))}, expected its original agent ${rbAgents.get(taskId)}`);
      }
    }
    if (parity.mismatches.length > 0) throw new Error(`toolroll update --status --json and ${apiSource} disagreed in the rollback sub-case: ${JSON.stringify(parity.mismatches.slice(0, 3))}`);

    const report = {
      from: VERSION_A,
      to: VERSION_B,
      adoptedBuilds: runningBefore.map(r => ({ taskId: r.task_id, runId: Number(r.id), hostPid: beforeHostPids.get(String(r.task_id)).hostPid, agentPid: beforeAgentPids.get(String(r.task_id)) })),
      downloadVerifyMs: timings.downloadDoneAt - timings.requestedAt,
      stopToHealthyMs,
      adoptToReadyMs: timings.adoptedReadyAt - timings.healthyAt,
      totalMs: timings.adoptedReadyAt - timings.requestedAt,
      parity: { source: apiSource, ...mainParity },
      rollback: { failedVersion: VERSION_C, restored: VERSION_B, stopToRestoredHealthyMs: rbStopToHealthyMs, closedOutBehindGate: "build-gamma", carriedOver: "build-delta", paritySamples: parity.samples },
    };
    console.log(`[update-journey timings] download/verify=${report.downloadVerifyMs}ms stop->healthy=${report.stopToHealthyMs}ms healthy->adopted-ready=${report.adoptToReadyMs}ms total=${report.totalMs}ms parity=${mainParity.samples} samples (${mainParity.states.join(" → ")}) via ${apiSource}`);
    console.log(`[update-journey rollback] ${VERSION_C} failed its health check; stop->restored ${VERSION_B} healthy=${rbStopToHealthyMs}ms; gamma closed out from its exit record, delta carried over; 0 strikes`);
    return report;
  } catch (error) {
    keepScratchState();
    throw error;
  } finally {
    await stopWorker();
    await stopConsole();
    await cleanupScratchHosts();
    await context.close().catch(() => {});
  }
});

standIn.close(); standIn.closeAllConnections(); idpServer.close(); idpServer.closeAllConnections();
// An install a selection of journeys left running (--only without the last one); finish stops anything else still owned.
for (const one of installs) await one.stop().catch(error => w.say(`couldn't stop a fresh install: ${error.message}`));
await w.finish(group === null ? "Toolroll end to end" : `Toolroll end to end: ${group}`);

