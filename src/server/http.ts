/** HTTP answers every console route shares: server options, body limits, safe responses, redirects and return paths. */
import { systemPaint as paint } from "../design/palettes.js";
import type { TerminalHost } from "../live-terminal.js";
import { html, htmlString, isHtml, styleElement, type Html } from "../html.js";
import { chatResultHref as sharedResultHref } from "../chat-controls.js";
import { taskLinkOf } from "../task-link.js";
import { type CliHttpOptions,type RunOperateAs } from "../cli-http.js";
import { type CodingWorkspace } from "../agent-thread/coding-compat.js";
import { hasForbiddenControls } from "../decision.js";
import { type run as execRun } from "../exec.js";
import { type MailSender } from "../flow-actions.js";
import { type FetchLike } from "../flow-share.js";
import { type TriggerIo } from "../flow-triggers.js";
import { type InstallMethod } from "../install-method.js";
import { type IntegrationIo } from "../integrations.js";
import { type VersionRunner } from "../model-catalog.js";
import { type cloneGithubRepo,type listGithubRepos,type previewGithubRepo } from "../onboard.js";
import { type PublishExec } from "../publish.js";
import { type ReleaseStartDeps } from "../release-start.js";
import { type ResultTab } from "../result-review.js";
import { type Store } from "../store.js";
import { type SubscriptionLeadRunner } from "../subscription-chat.js";
import { type launchRuntimeUpdate } from "../toolroll-update.js";
import { timingSafeEqual } from "node:crypto";
import { type IncomingMessage,type ServerResponse } from "node:http";
import type { NetworkInterfaceInfo } from "node:os";
import { SIGN_IN_LINK_PATH } from "./session.js";
import { requestContext } from "./request-context.js";
import { encodeBody, encodedHeaders, type Compression } from "./compress.js";
import { matchRoute } from "./route-table.js";
import { type FolderLookRunner } from "../folder-look.js";
import { type ProjectIdentities } from "../project-identity.js";
import { type LearningRunner } from "../learning-look.js";

export type ServeOptions = {
  /** Disable phone terminal negotiation explicitly. */
  internalPhoneTerminals?: boolean;
  /** Tests: runs a person's command for the HTTP MCP gateway instead of operate.ts's. */
  runOperateAs?: import("../mcp-person.js").RunOperateAs;
  /** `toolroll demo`: the scripted lead that answers Chat instead of a model. */
  demoLead?: import("../demo.js").DemoLead;
  /** Tests: the bin whose real path says how Toolroll was installed (Settings → Updates' command). */
  installBin?: string;
  /** Tests: override the running Node's SQLite version for the console warning banner. */
  nodeSqlite?: string | null;
  /** Tests: override installed Node candidate paths listed in the console warning banner without executing them. */
  nodeCandidates?: () => string[];
  /** Native coding workspace injection for isolated integration tests. */
  codingWorkspace?: CodingWorkspace;
  /** Live terminals (tests stand their own in; null turns them off). Default: one on a machine that runs agents. */
  terminalHost?: TerminalHost | null;
  /** Test seam: override Direct Chat clone/spawn/custody behavior in isolated server tests. */
  directChatSeams?: Partial<import("../agent-thread/direct-host.js").DirectChatHostSeams>;
  /** The environment an agent's own sign-in or install is resolved and started from (the Agents screen; terminals.ts
   * agentStart): default this process's. Tests stand theirs in (a PATH of stand-in binaries). */
  agentCommandEnv?: () => NodeJS.ProcessEnv;
  /** Test seam: the terminal program an agent's sign-in from a paired phone starts in. */
  agentSignInSpawn?: import("../live-terminal.js").PtySpawn;
  /** Read-only worker connections for heavy reads (read-executor.ts); only tests may explicitly select 0 for in-process reads. */
  readWorkers?: number;
  store: Store;
  evidenceRoot: string;
  clock?: () => Date;
  /** Tests: a scheduler that keeps `clock`'s time, for a sign-in check's deadline, a new task's wait for one and the
   * background passes. */
  schedule?: import("../maintenance.js").Schedule;
  /**
   * The console's canonical https origin, when TLS terminates in front
   * (arc 3 finding 2/16): EXACTLY an origin — no path, query, credentials.
   * The one trust anchor for secure-context features: it joins the allowed
   * hosts, its origin authorizes POSTs, cookies turn Secure, and the
   * install/push cards light up. X-Forwarded-* is consulted only from a
   * loopback peer, the same-host proxy (public-access.ts).
   */
  publicUrl?: string;
  /** Tests: the shared command boundary `POST /api/cli` runs (default: operate.ts's runOperateAs). */
  cliRunner?: RunOperateAs;
  /** Tests: remote command metadata until the shared contract declares it. */
  cliModeOf?: CliHttpOptions['modeOf'];
  /** Tests: whether a password on a request is still accepted (default: this release's version, password-bearer.ts). */
  passwordBearerAccepted?: boolean;
  /** Tests: the clock request budgets for API tokens count by (request-budget.ts). */
  requestBudgetClock?: () => number;
  /** Where repos.json lives — every enrollment locks exactly this file. */
  registryPath?: string;
  /** This console fronts an `up` process: onboarding copy says how to watch. */
  upConsole?: boolean;
  /**
   * The lead on by default (onboarding): with no lead set up, the agent CLI
   * signed in on this computer runs it, once. `up` and `serve` turn this on;
   * tests opt in.
   */
  leadByDefault?: boolean;
  /** Test seam: the operating system the sign-in command is written for. */
  platform?: NodeJS.Platform;
  /** Test seam: whether this machine has an OS fence (macOS sandbox or bubblewrap) for checks. */
  fenceAvailable?: () => boolean;
  /** Test seam: starting a release from console (`POST /release/start`). */
  releaseStart?: ReleaseStartDeps;
  /** Extra Host values this server answers as (a Tailscale name, a LAN ip:port). */
  allowedHosts?: readonly string[];
  /**
   * This computer's names on its tailnet (onboarding): read at start and every
   * few minutes; the console answers to each on its own port without an
   * --allow-host, and the phone card names the address. Absent = none.
   */
  tailnetNames?: () => Promise<readonly string[]>;
  /** Test seam: network interfaces used to verify direct Tailscale socket local addresses. */
  tailnetInterfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
  /**
   * The first-account road (setup review): while NO approver exists, the
   * login page offers "create the first account", gated by this code —
   * printed once by the process that started the server, never stored.
   * Five wrong codes close the road until the server restarts. The moment
   * an approver exists, the page is the ordinary sign-in.
   */
  setupCode?: string;
  /**
   * Where the Telegram bot token lives when set from here. Present = the
   * settings card renders; absent = no settings surface at all.
   */
  telegramTokenFile?: string;
  /** Where messaging config files live (beside the database) — enables the
   * primary-messenger selector on the settings screen. */
  configDir?: string;
  /** Where earlier builds' browser bundles are kept (beside the database), so a tab opened before an upgrade still
   * loads the one it names (browser-shell.ts retainBrowserAssets). Absent: only this build's are served. */
  browserAssetCache?: string;
  /** Test seam for the Slack setup handshake. */
  slackFetcher?: typeof fetch;
  /** Settings → Updates seams: the latest release, how this Toolroll was
   * installed, its version, and how the updater job starts. Tests and
   * screenshots inject these; production reads the registry and launchd. */
  updates?: { latest?: () => Promise<{ version: string }>; method?: InstallMethod; current?: string; dist?: string; launch?: typeof launchRuntimeUpdate;
    /** The `toolroll` command on PATH (tests); the console runs as the service, so a different one is drift. */
    command?: () => { dist: string; version: string | null } | null };
  discordFetcher?: typeof fetch;
  /** Injected by tests: Microsoft sign-in, key metadata and Teams conversation calls. */
  teamsFetcher?: typeof fetch;
  /** Injected by tests: how "Check now" reaches GitHub (gh) and Linear (fetch). */
  flowTriggerIo?: Partial<TriggerIo>;
  /**
   * The repo this console serves. Scopes run evidence to that repo's tasks
   * (and unplaced ones) and turns on the gaps and capabilities views —
   * without it those pages say so instead of guessing.
   */
  repo?: string;
  /**
   * The full authorization ceiling (v2 review, finding 1): `repos` this
   * server may show and operate on, plus `projectRoots` under which any git
   * repository qualifies. `repo` above is sugar for one entry in `repos`.
   * No configuration at all is the legacy unscoped mode — everything
   * visible, and stated as such where the code decides.
   */
  repos?: readonly string[];
  projectRoots?: readonly string[];
  /** Repositories the co-located `up` process has proved and is watching.
   * Kept as a callback so projects added after startup appear immediately
   * without turning the durable registry itself into an authorization source. */
  currentRepos?: () => readonly string[];
  /** Injected by tests: the fetch direct-API chat turns use, and where chat
   * keys are read from (defaults to process.env). */
  chatFetcher?: typeof fetch;
  /** Subscription-backed mate transport; injected in tests so no real
   * Codex or Claude membership turn is consumed. */
  subscriptionChatRunner?: SubscriptionLeadRunner;
  /** Tests: how the workbench's look is read and changed (view-tools.ts); production runs the checked workbench binary. */
  viewRunner?: import("../view-tools.js").ViewRunner;
  /** Tests: stands in for `codex mcp list --json` in the project (the Tools page's "Found on this computer"). */
  codexToolList?: (cwd: string) => Promise<string | null>;
  /** Tests: the home whose ~/.toolroll (or older ~/.standing-orders) tool-secrets and ~/.claude.json the Tools page uses. */
  toolHome?: string;
  /** v87: sends Send email steps' mail and the settings test (tests inject one). */
  mailSender?: MailSender;
  /** Injected by tests: how Flows → Import fetches a flow file's address. */
  flowFetch?: FetchLike;
  /** v89: Google's token endpoint (tests inject a scripted one). */
  googleFetch?: typeof fetch;
  /** Tests: every request a one-click connection makes (discovery, registration, tokens). */
  connectFetch?: typeof fetch;
  /** Tests: every request sign-in with the identity provider makes (discovery, keys, tokens). */
  ssoFetch?: typeof fetch;
  /** Cockpit B1: this `up` console's instance secret (null: none — the instance route answers 404). */
  instanceSecret?: () => string | null;
  /** v147 (easy-start C2): this console start's key epoch, minted once per start (absent: the server mints its own).
   * A session's mutation key is bound to it; a key from another start is stale. */
  keyEpoch?: string;
  /** Easy-start C2: the browser mutation key. On (a real console start, operate.ts startConsole), a protected loopback
   * install's browser sessions carry a key every mutation must present (server/mutation-key.ts). Off: unchanged. */
  browserKey?: boolean;
  /** v137: whether this console is draining (its `up` is stopping): /healthz says so at once, and pages say Toolroll is restarting. */
  draining?: () => boolean;
  /** Cockpit E: how Finder is asked to reveal a proved checkout (tests pass their own; never a launch). True: shown. */
  revealPath?: (path: string) => Promise<boolean> | boolean;
  chatEnv?: Record<string, string | undefined>;
  /**
   * The live peek's locality ASSERTION (live-peek v3 §3): the administrator
   * who starts serve names the runner this machine owns. This is documented
   * as an assertion, not machine-bound credential enforcement — the product
   * has none anywhere. Absent = the peek is off, and says so.
   */
  desktopIdentity?: string;
  /** Trusted native admission callback; enrollment rows alone never supply this authority. */
  additionalProjectRepos?: () => readonly string[];
  /** The co-located `up`'s exact admitted repositories, read on every request: its startup projects plus those
   * added since (`repos add`, the lead, the console) and minus those removed. When given it replaces `repos` as
   * the exact part of the ceiling, so an addition or removal shows without a restart. */
  admittedRepos?: () => readonly string[];
  /** Saved project lines this `up` start deferred because their folder could not be read yet (monotonically narrowed
   * as they connect or are removed). Never widens `liveCeiling()`; scopes blocked-project listing and retry/remove. */
  deferredRepos?: () => readonly string[];
  /** Subset of `deferredRepos` whose probe already completed and found the folder unreachable. */
  unavailableDeferredRepos?: () => readonly string[];
  connectionProbe?: typeof execRun;
  /** The console's background checks (docs/plans/get-side-effects.md): sign-in checks, integration checks, model
   * lists and the tidy-ups pages used to do. On for `up` and `serve`; a test turns them on, and `backgroundChecksMs` sets
   * how often they run and ask this computer's agents again. */
  backgroundChecks?: boolean;
  backgroundChecksMs?: number;
  /** The deploy check's rehearsal (docs/plans/release-from-main.md, part C): pages only. No queue, team, lead upkeep,
   * telemetry or background check starts, whatever else is set. */
  rehearsal?: boolean;
  /** Injected by tests: told after each background pass has finished, every check it started included, so a test waits
   * for passes (a fact), never for a stretch of time. */
  onBackgroundPass?: () => void;
  /** Tests: how a person's folders are read off the console's thread (folder-look.ts), and how long a read may take. */
  folderLook?: FolderLookRunner;
  folderLookMs?: number;
  /** Project identities resolved off the console's thread (project-identity.ts); `up` and `serve` pass them. Absent:
   * the old synchronous reads (embedders and tests). */
  identities?: ProjectIdentities;
  /** Tests: how the background pass runs one project's learning recovery in a process of its own. */
  learningRunner?: LearningRunner;
  connectionHome?: string;
  /** Test seam for Chat's first tasks: the `gh` and `git grep` reads. */
  firstTaskRunner?: typeof execRun;
  /** Test seam for Settings → Integrations: how its checks reach services (fetch, gh, mail servers). */
  integrationIo?: Partial<IntegrationIo>;
  modelCatalogFetcher?: typeof fetch;
  /** Test seams for Settings → Models: CLI version probes and the PATH they search. */
  modelRunner?: VersionRunner;
  modelPath?: string;
  localRunner?: string;
  /** The checkout pool root the peek confines itself to (realpath-proved). */
  poolRoot?: string;
  /**
   * Editor deep links (arc 6): a DEPLOYMENT capability, not an activation.
   * vscode:// links open on the BROWSER's machine, so links render only
   * when three statements align: the operator started serve with
   * --editor vscode AND --runner (this machine owns the worktrees), the
   * run belongs to that runner, and THIS session turned links on for
   * this device. "vscode" is the only value; the scheme is never data.
   */
  editorLinks?: "vscode";
  /** Injected by tests: the onboarding ceremony's gh-facing halves — the
   * ceremony's gating, nonce, and enrollment logic is what the HTTP tests
   * prove; gh itself is proved by onboard.test.ts. */
  ghPreview?: typeof previewGithubRepo;
  ghClone?: typeof cloneGithubRepo;
  ghList?: typeof listGithubRepos;
  /** Injected by tests: the git and gh calls pull-request setup and Merge make. */
  publishExec?: PublishExec;
  /** Injected by tests: shared browser controller and 1Password credential broker. */
  browserManager?: import("../browser-control.js").BrowserControlManager;
  credentialBroker?: import("../credential-broker.js").CredentialBroker;
};
// A note is at most NOTE_BYTE_CAP (16,000) UTF-8 bytes, which URL encoding
// can triple: room for one whole, before canonical text validation.
export const BODY_CAP = 64 * 1024;

/** How long a stop waits for subagents and the lead's follow pass before closing anyway. */
export const SHUTDOWN_WAIT_MS = 5_000;

// ---- path plumbing ---------------------------------------------------------

/**
 * Match `/t/<id>` (suffix "") or `/t/<id>/<verb>` — the id percent-decoded
 * exactly once, refused when it does not decode, is oversized, or carries
 * control characters. Legacy CLI-created ids are free-form; the URL is not.
 */
export function matchTaskPath(pathname: string, suffixPattern: string): { taskId: string; verb: string } | null {
  const match = new RegExp(`^/t/([^/]+)${suffixPattern === "" ? "$" : suffixPattern}`).exec(pathname);
  if (match === null) return null;
  let taskId: string;
  try {
    taskId = decodeURIComponent(match[1] as string);
  } catch {
    return null;
  }
  if (taskId.length === 0 || taskId.length > 64 || hasForbiddenControls(taskId)) return null;
  return { taskId, verb: match[2] ?? "" };
}

export function taskHref(taskId: string): string {
  return `/t/${encodeURIComponent(taskId)}`;
}


// ---- rendering -------------------------------------------------------------

export const SAFETY = {
  "Content-Security-Policy":
    "default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'; manifest-src 'self'; worker-src 'self'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
} as const;

/** A text/html answer carries markup (Html); every other type, its own text. */
export type ResponseBody<T extends string> = T extends `text/html${string}` ? Html : string;

/** `compress`: a page answer the browser may take compressed (compress.ts): only sendScreen passes it. */
export function respond<T extends string>(response: ServerResponse, status: number, type: T, body: ResponseBody<T>, compress?: Compression): void {
  // A route that set its OWN policy (the service worker's default-src
  // 'none') or its own caching (the pre-auth assets) keeps it —
  // writeHead's headers would otherwise win.
  const own = response.getHeader("content-security-policy");
  const cache = response.getHeader("cache-control");
  // The first-account form's page sends `same-origin` so its own post names this console (signup-gate.ts).
  const referrer = response.getHeader("referrer-policy");
  const text: string = isHtml(body) ? htmlString(body) : body as string;
  const encoded = compress === undefined || status === 304 ? null : encodeBody(text, compress);
  response.writeHead(status, {
    ...SAFETY,
    ...(own === undefined ? {} : { "content-security-policy": own as string }),
    ...(cache === undefined ? {} : { "Cache-Control": cache as string }),
    ...(referrer === "same-origin" ? { "Referrer-Policy": "same-origin" } : {}),
    "Content-Type": type,
    ...(encoded === null ? {} : encodedHeaders(encoded)),
  });
  response.end(encoded === null ? text : encoded.bytes);
}

/**
 * A page response. With a nonce, this response's CSP admits exactly the one
 * inline script the shell stamped with the same value — generated per
 * response, never shared, never 'unsafe-inline' (Codex board review,
 * finding 9). Everything else keeps the constant script-free policy.
 */
export function page(response: ServerResponse, status: number, document: Html, nonce?: string, fetches?: boolean, compress?: Compression): void {
  if (nonce === undefined) return respond(response, status, "text/html; charset=utf-8", document, compress);
  const encoded = compress === undefined ? null : encodeBody(htmlString(document), compress);
  response.writeHead(status, {
    ...SAFETY,
    "Content-Security-Policy":
      `default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'; manifest-src 'self'; worker-src 'self'; img-src 'self'; script-src 'nonce-${nonce}'; ` +
      // connect-src only when the page's script actually fetches (a region
      // poller, the full chrome beat, or the minimal sensitive-page beat).
      `${fetches === true ? "connect-src 'self'; " : ""}form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
    "Content-Type": "text/html; charset=utf-8",
    ...(encoded === null ? {} : encodedHeaders(encoded)),
  });
  response.end(encoded === null ? htmlString(document) : encoded.bytes);
}

/**
 * An outside sign-in comes back only to the browser that started it: the
 * start leaves the visit's state in this cookie (Lax, so it rides the
 * service's redirect back; the session cookie is Strict and doesn't), and a
 * return whose state isn't the one this browser holds is refused. So nobody
 * can start a sign-in and have someone else finish it into their project.
 */
/** A moment's page on the way to or back from another site's sign-in: no stylesheet may load there, so the palette rides inline. */
export const HANDOFF_STYLE = styleElement(`:root{color-scheme:light dark}body{font:15px/1.5 -apple-system,system-ui,sans-serif;margin:2rem;background:${paint.surfaceWindow};color:${paint.textPrimary}}a{color:${paint.tintAction};text-underline-offset:3px}`);
export const SIGN_IN_COOKIE = "so-sign-in";
export function startedHere(request: IncomingMessage, state: string): boolean {
  const held = new RegExp(`(?:^|;\\s*)${SIGN_IN_COOKIE}=([A-Za-z0-9_-]{16,128})`).exec(request.headers.cookie ?? "")?.[1];
  return held !== undefined && held.length === state.length && timingSafeEqual(Buffer.from(held), Buffer.from(state));
}
export const signInSpent = (path: string) => `${SIGN_IN_COOKIE}=; Path=${path}; Max-Age=0; HttpOnly; SameSite=Lax`;

/**
 * Off to another site's sign-in (Google, a service's one-click connection):
 * a page that moves on by itself. Not a redirect: every page's form-action
 * 'self' also covers where a form's answer redirects, so a browser stops a
 * form that is answered with another site's address.
 */
export function goOutside(response: ServerResponse, to: string, words: string, bind: { state: string; path: string; secure: boolean }): void {
  response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "x-frame-options": "DENY",
    "set-cookie": `${SIGN_IN_COOKIE}=${bind.state}; Path=${bind.path}; Max-Age=900; HttpOnly; SameSite=Lax${bind.secure ? "; Secure" : ""}`,
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'" });
  response.end(htmlString(html`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="0;url=${to}"><title>Toolroll</title>${HANDOFF_STYLE}<p>${words} <a href="${to}">Continue</a></p>`));
}

/** Work the caller is waiting for. Its signal fires when they leave. */
export async function whileOpen<T>(response: ServerResponse, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const gone = new AbortController(), close = () => { if (!response.writableEnded) gone.abort(); };
  if (response.destroyed) gone.abort();
  response.once("close", close);
  try { return await work(gone.signal); } finally { response.off("close", close); }
}

/** A form's answer: back to `page` (which may carry its own query) saying `said` or `problem` words, then an anchor. */
export function sayTo(response: ServerResponse, page: string, anchor = ""): (key: "said" | "problem", words: string, at?: string) => void {
  const join = page.includes("?") ? "&" : "?";
  return (key, words, at = anchor) => redirect(response, `${page}${join}${key}=${encodeURIComponent(words)}${at}`);
}
export function redirect(response: ServerResponse, to: string): void {
  // Set as a header (not only in writeHead) so the answer can be read back after: a refused act's redirect names it.
  response.setHeader("Location", to);
  response.writeHead(303, { ...SAFETY });
  response.end();
}


export const taskChatHref = (taskId: string): string => `/chat?task=${encodeURIComponent(taskId)}`;
/** A project's own lead thread (v77). */
export const projectChatHref = (repo: string): string => `/chat?project=${encodeURIComponent(repo)}`;

export function safeReturn(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return "/";
  // A backslash is a slash to a browser's URL parser (`/\evil` → `//evil`), so it is refused too (v3 review, finding 10).
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\") || /[\r\n\t\u0000-\u001f]/.test(raw) || raw.length > 512) return "/";
  try {
    const path = decodeURIComponent(new URL(raw, "http://standing-orders.local").pathname);
    if (path.startsWith("//") || path.includes("\\") || /[\u0000-\u001f\u007f]/.test(path)) return "/";
  } catch { return "/"; }
  return raw;
}

// Keep existing deep links, including aliases and the provider's authorization page.
const LOGIN_RETURN_PAGES = /^\/(oauth\/authorize|t\/[^/]+|r\/[1-9]\d*|canvas\/[a-zA-Z0-9_-]{1,100}|code(?:\/[a-f0-9]{32}(?:\/ship)?)?|review|chat|tasks|work|board|projects|routines|recipes|fleet|settings(\/[a-z-]+|\/change\/[a-z-]+)?|mode)$/;

// Reuse the router's exact bounds and precedence. A browser GET alone can also be a download,
// a live read or an approval ceremony, so new destinations must be chosen explicitly.
const WORKSPACE_RETURN_ROUTES = new Set([
  "flows.page", "flow.page", "flows.new", "flows.gallery", "kits", "kit.page", "subagents", "subagent.page",
  "recipes.run", "recipes.start", "recipes.new", "recipes.edit", "recipes.from-task", "recipes.preview",
  "projects.browse", "projects.pick", "projects.github", "projects.project", "projects.map", "projects.flaky",
  "roadmap.page", "roadmap.item", "library.page", "search", "archive.page", "tasks.archive", "tasks.new",
  "direct-chat.page-list", "direct-chat.page", "decision.page", "sweep.page", "agents", "people.page",
  "spend", "ledger", "welcome", "menu", "caps", "control", "control.connection", "settings.whats-new",
]);

function workspaceReturn(url: URL, decodedPath: string): boolean {
  if (url.searchParams.has("format")) return false;
  const route = matchRoute("GET", url.pathname, "console");
  if (!route?.callers.includes("cookie")) return false;
  if (decodedPath !== url.pathname && matchRoute("GET", decodedPath, "console")?.id !== route.id) return false;
  if (route.id === "task.evidence") return url.searchParams.get("print") === "1";
  return WORKSPACE_RETURN_ROUTES.has(route.id);
}

/** A same-site document only. Never return through a sign-in loop, a fragment fetch or a secret query. */
export function loginReturn(raw: string | null | undefined): string {
  const safe = safeReturn(raw);
  if (safe === "/" || /^\/\?alert=[1-9]\d{0,14}$/.test(safe)) return safe;
  let parsed: URL;
  try {
    parsed = new URL(safe, "http://standing-orders.local");
  } catch {
    return "/";
  }
  if (parsed.origin !== "http://standing-orders.local" || parsed.username !== "" || parsed.password !== "") return "/";
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    return "/";
  }
  if (/^\/\/|\\|[\r\n\t\u0000-\u001f]/.test(decodedPath) || /^\/(login|logout|signup|join)(\/|$)/.test(decodedPath)) return "/";
  if (parsed.searchParams.has("fragment") || (!LOGIN_RETURN_PAGES.test(decodedPath) && !workspaceReturn(parsed, decodedPath))) return "/";
  for (const key of [...parsed.searchParams.keys()]) {
    if (/token|password|secret|csrf|code|key|auth/i.test(key)) parsed.searchParams.delete(key);
  }
  const query = parsed.searchParams.toString();
  return `${parsed.pathname}${query === "" ? "" : `?${query}`}`;
}

/** A request path fit for a log: the one-time sign-in link's code is left out. */
export function redactedPath(path: string): string {
  return path.startsWith(SIGN_IN_LINK_PATH) ? `${SIGN_IN_LINK_PATH}…` : path;
}

/** The sign-in page that comes back to `path` afterwards, or plain /login when the path is not one to come back to. */
export function loginHref(path: string): string {
  const back = loginReturn(path);
  return back === "/" ? "/login" : `/login?return=${encodeURIComponent(back)}`;
}

/** Chat actions may return only to the unified chat or one task-focused
 * lens. Other same-site paths are valid elsewhere, but not for chat forms. */
export function safeChatReturn(raw: string | null | undefined): string {
  const safe = safeReturn(raw);
  try {
    const parsed = new URL(safe, "http://standing-orders.local");
    if (parsed.pathname !== "/chat") return "/chat";
    const conversation=parsed.searchParams.get('conversation');
    if(conversation&&/^[a-f0-9-]{36}$/.test(conversation))return `/chat?conversation=${encodeURIComponent(conversation)}`;
    if(parsed.searchParams.get('private')==='1')return '/chat?private=1';
    const task = parsed.searchParams.get("task");
    return task !== null && task.length > 0 && task.length <= 64 && !hasForbiddenControls(task)
      ? taskChatHref(task)
      : "/chat";
  } catch {
    return "/chat";
  }
}

export function chatReturnWithSaid(back: string, said: string): string {
  return `${back}${back.includes("?") ? "&" : "?"}said=${encodeURIComponent(said)}`;
}

export const chatReturnWithLatest = (back: string): string => `${back}#latest`;

/** A result's one address (task-link.ts): its task page's Result section, at the run when one is named, never a
 * project path (the page finds the result's project itself and keeps the person's own). */
export const reviewHref = (taskId: string, runId: number | null = null): string => taskLinkOf({ task: taskId, run: runId, result: true });

/** A result's address from a chat surface: the same one result view (task-link.ts). */
export const chatResultHref = (taskId: string, runId: number, tab: ResultTab = "summary"): string => sharedResultHref(taskId, runId, tab);

/** The chat's own result detail (package 3), kept for addresses already sent: the same panel, opened beside the
 * conversation. Only that panel's own tabs and forms link here; every other surface links to the task page. */
export const chatPanelResultHref = (taskId: string, runId: number, tab: ResultTab = "summary"): string =>
  `/chat?task=${encodeURIComponent(taskId)}&result=${runId}${tab === "summary" ? "" : `&tab=${tab}`}`;

// ---- request plumbing ------------------------------------------------------

const JSON_BODIES = new WeakMap<URLSearchParams, { ok: true; data: Record<string, unknown> } | { ok: false }>();

/**
 * The raw parsed JSON object attached to `params` when `form(..., allowJson = true)` parsed an `application/json` body.
 * Returns `null` when the request was not JSON (e.g. `application/x-www-form-urlencoded`), `{ ok: false }` on malformed
 * JSON or non-object JSON, and `{ ok: true, data }` (with `csrf` omitted) otherwise.
 */
export function jsonBodyOf(params: URLSearchParams): { ok: true; data: Record<string, unknown> } | { ok: false } | null {
  return JSON_BODIES.get(params) ?? null;
}

export class BodyTooLarge extends Error {}
/** How far Pages read past their limit, so a browser still sending gets its 413 instead of a broken connection. */
export const PAGE_DRAIN = 4 * 1024 * 1024;

/** Reads a request body up to `cap` and cuts the connection past it. With `drain`, up to that much more is read and dropped first. */
export async function form(request: IncomingMessage, cap = BODY_CAP, allowJson = false, drain = 0): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > cap + drain) throw new BodyTooLarge("body too large");
    if (size <= cap) chunks.push(chunk as Buffer); else chunks.length = 0;
  }
  if (size > cap) throw new BodyTooLarge("body too large");
  const raw = Buffer.concat(chunks).toString("utf8");
  const contentType = String(request.headers["content-type"] ?? "");
  if (allowJson && request.method === "DELETE" && raw.trim() === "" && contentType === "") {
    const params = new URLSearchParams();
    const headerCsrf = request.headers["x-csrf-token"];
    if (typeof headerCsrf === "string") params.set("csrf", headerCsrf);
    return params;
  }
  if (allowJson && /^application\/json(?:\s*;|$)/i.test(contentType)) {
    const params = new URLSearchParams();
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        const clean: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (key !== "csrf") clean[key] = value;
          if (typeof value === "string") params.set(key, value);
          else if (typeof value === "number" || typeof value === "boolean") params.set(key, String(value));
          else if (Array.isArray(value)) params.set(key, JSON.stringify(value));
        }
        JSON_BODIES.set(params, { ok: true, data: clean });
      } else {
        JSON_BODIES.set(params, { ok: false });
      }
    } catch {
      /* malformed JSON: leaves params empty so route handler returns 400 */
      JSON_BODIES.set(params, { ok: false });
    }
    const headerCsrf = request.headers["x-csrf-token"];
    if (typeof headerCsrf === "string" && !params.has("csrf")) params.set("csrf", headerCsrf);
    return params;
  }
  return new URLSearchParams(raw);
}

/** A refused chat setting (POST /chat/config): back on the lead's settings it is a ?problem=, which the page's section
 * shows in place with the edits kept; elsewhere it stays the chat's said line. */
export function chatRefusal(back: string, words: string): string {
  return back === "/settings/lead" ? `/settings/lead?problem=${encodeURIComponent(words)}` : chatReturnWithSaid(back, words);
}

/** The longest page a refusal's "Set a password" link carries on to. */
export const PASSWORD_SET_NEXT_MAX = 512;
/**
 * Where /password/set continues once the first password is set (easy-start C4): a page of this console a browser can
 * open, as path and query only — one leading slash, never two, no backslash, no scheme or host (also once decoded),
 * no control characters, at most PASSWORD_SET_NEXT_MAX characters, never the sign-in, sign-out, sign-up, join or
 * password roads, never a region fetch, query keys that could carry a secret dropped. Anything else is home ("/").
 */
export function passwordSetNext(raw: string | null | undefined): string {
  if (typeof raw !== "string" || raw === "" || raw.length > PASSWORD_SET_NEXT_MAX) return "/";
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\") || /[\u0000-\u001f\u007f]/.test(raw)) return "/";
  let parsed: URL;
  try { parsed = new URL(raw, "http://standing-orders.local"); } catch { return "/"; }
  if (parsed.origin !== "http://standing-orders.local" || parsed.username !== "" || parsed.password !== "") return "/";
  let decoded: string;
  try { decoded = decodeURIComponent(parsed.pathname); } catch { return "/"; }
  if (/^\/\/|\\|[\u0000-\u001f\u007f]|^\/[a-z][a-z0-9+.-]*:/i.test(decoded) || /^\/(login|logout|signup|join|password)(\/|$)/.test(decoded)) return "/";
  if (parsed.searchParams.has("fragment") || matchRoute("GET", parsed.pathname, "console") === null) return "/";
  for (const key of [...parsed.searchParams.keys()]) if (/token|password|secret|csrf|code|key|auth/i.test(key)) parsed.searchParams.delete(key);
  const query = parsed.searchParams.toString();
  const next = `${parsed.pathname}${query === "" ? "" : `?${query}`}`;
  return next.length > PASSWORD_SET_NEXT_MAX ? "/" : next;
}
/**
 * The page a refused request was on, for its "Set a password" link: a page read is itself; a refused form is its own
 * address when a browser can open it (a settings page posting to itself), else the nearest page above it
 * (`/t/x/complete` → `/t/x`, `/flows/example` → `/flows`), since
 * the console sends no Referer to name the page the form was on. Checked by passwordSetNext; else home.
 */
export function refusalNext(method: string, url: URL): string {
  if (method === "GET" || method === "HEAD") return passwordSetNext(url.pathname + url.search);
  const parts = url.pathname.split("/").filter(part => part !== "");
  for (; parts.length > 0; parts.pop()) {
    const page = passwordSetNext(`/${parts.join("/")}`);
    if (page !== "/") return page;
  }
  return "/";
}

/**
 * Whether an act asked for its answer in place (live-pages-and-home.md B2.3): `x-toolroll-act: in-place` turns the
 * answer into a small JSON outcome (`{ outcome, words }`) instead of a page or a redirect. It chooses only the answer's
 * shape: a handler reads it after every proof and authorisation decision is made, and no decision ever reads it.
 */
export function answersInPlace(request: IncomingMessage | null | undefined): boolean {
  return request?.headers["x-toolroll-act"] === "in-place";
}

/**
 * A terminal client's act (the terminal workbench, solo-workbench plan T1) asks for its answer in place with both
 * `x-toolroll-act: in-place` and `x-toolroll-client: terminal`; serve.ts notes it in the request's facts. Its refusals
 * then answer `{ outcome: "refused", words }` with their status instead of a page: the same words the page would show,
 * so the terminal says them in one line. It shapes only the answer, read where a refusal is already decided (refuse,
 * a task page's or the new-task page's refusal). Work's in-place Retry and Archive use the same answer.
 * No decision reads it. True when it answered.
 */
export function refusedInPlace(response: ServerResponse, status: number, words: string): boolean {
  const facts = requestContext.getStore();
  const batch = (facts?.routeId === "task.act.requeue" || facts?.routeId === "task.act.archive") && answersInPlace(response.req);
  if ((!batch && !facts?.terminalAct) || status < 400 || response.headersSent) return false;
  respond(response, status, "application/json; charset=utf-8", JSON.stringify({ outcome: "refused", words }));
  return true;
}
