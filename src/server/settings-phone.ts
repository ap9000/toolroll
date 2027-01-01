/**
 * Settings → Phone: turn phone access on or off, pair an iPhone (the Toolroll app), and rename or remove paired phones.
 *
 * Every act is the signed-in approver's own, from a full browser session (route-table.ts: approver, self). Turning
 * access on or off and removing a phone take the password again (a step-up); pairing is a credential act — the typed
 * password, always (settings-proofs.ts phone-pair, as Telegram's pairing). An account without a password is told to set
 * one and offered nothing it couldn't finish. The pairing QR carries one-time secrets, so it is drawn only on that
 * POST's answer (sensitive, never cached), never on a GET. That answer and this page follow the pairing on their own:
 * the page script reads GET /settings/phone/pairings/:id (the same session's own pairing, as JSON, no secrets) every
 * second, swaps the QR for the six-character code to compare, counts down, and reloads on the outcome. Confirming the
 * code also opens passkey setup for that phone when the account has none yet (ADR 0005), and the page then shows the
 * last step and reloads once the passkey arrives. Without JavaScript the page still works by reload. A pairing answers
 * only to the session that started it.
 *
 * Everything this page asks of the companion engine goes through phone-engine-api.ts (the frozen §7 interfaces).
 */

import { canvasProjectId } from "../canvas-reads.js";
import { canvasIdKey } from "../companion/canvas.js";
import { protectedProject } from "../companion/phone-policy.js";
import { liveInstallOwner } from "../owner-mode.js";
import { createHash } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { PhoneViewData } from "../browser/views/settings-types.js";
import { rereadBrowser } from "./live.js";
import { isLevel } from "../terminal-grants.js";
import { requireTerminal, TerminalRefusal, type GrantChange, type TerminalAccess } from "../companion/terminal-access.js";

import type { PhoneAccess } from "../companion/access.js";
import { standingPasskeyLease, clearPasskeyLeases, loosens, phoneApprovalPolicyOf, setPhoneApprovalPolicy } from "../companion/passkey-gate.js";
import { getPairedDevice } from "../companion/store.js";
import { CONSOLE_FORMS, checkResponse, readForm } from "../contracts/console-api.js";
import { isPhoneApprovalWindow } from "../phone-approvals-schema.js";
import { encodeQr } from "../qr.js";
import { authenticateAccount } from "../scope.js";
import { relativeAge } from "./chrome-helpers.js";
import type { HandlerContext } from "./handler-context.js";
import { handlersOf } from "./handler-registry.js";
import { redirect, respond } from "./http.js";
import { oneTimePhonePairScreen, settingsViewScreen } from "./one-time-secret.js";
import {
  cancelPairing, confirmPairing, isPasskeyEnrollmentOpen, listPasskeys, listPhones, openPasskeyEnrollment, pairingView, parsePasskeyWindowMinutes, passkeyWindowMinutes, pathStates, removePhone, renamePhone, revokePasskey, savePasskeyWindow, endPasskeyWindows, startPairing,
  openPasskeySetupForPairedPhone, closePasskeySetup,
  type AccountPasskeyRow, type HostedPathState, type PairingView, type PasskeyWindowMinutes, type PhoneService, type RetiredReason,
} from "./phone-engine-api.js";
import { refuse } from "./refuse.js";
import type { ServerRuntime } from "./runtime.js";
import { browserCaller, type Who } from "./session.js";

type CookieWho = Extract<Who, { via: "cookie" }>;

/** How to get the app while it isn't on the App Store (docs/companion-app.md). */
const COMPANION_DOCS_URL = "https://github.com/ap9000/toolroll/blob/main/docs/companion-app.md";
const DEFAULT_RELAY_HOST = "relay.toolroll.dev";
/** The longest name a phone may have (the engine sanitizes to the same bound). */
const PHONE_NAME_MAX = 48;
/** The passkey prompt's three choices (ADR 0005), in the page's words. */
const PASSKEY_PROMPTS: readonly PasskeyWindowMinutes[] = [0, 15, 60];
const windowChoice = (minutes: number): string => minutes === 0 ? "Ask every time" : "Once per session";
const promptLabel = (minutes: PasskeyWindowMinutes): string => minutes === 0 ? "Every approval" : minutes === 15 ? "Once per 15 minutes" : "Once per hour";

/** The session a pairing belongs to: the person, their account generation, and a hash of this session's form token
 * (never the token). Another tab of the same session shares it; another session doesn't. */
function bindingOf(who: CookieWho): string {
  return `${who.name}:${who.session.generation}:${createHash("sha256").update(who.session.csrf).digest("base64url").slice(0, 22)}`;
}

/** The QR as inline SVG dim + path data (digits and h/v/M/z only). */
function qrSvgData(text: string): { dim: number; path: string } {
  const code = encodeQr(text, "M");
  const border = 4, dim = code.size + border * 2;
  let path = "";
  for (let y = 0; y < code.size; y++) for (let x = 0; x < code.size; x++) if (code.dark(x, y)) path += `M${x + border},${y + border}h1v1h-1z`;
  return { dim, path };
}

/** A confirm code read aloud one character at a time, its two halves apart: "HFX-2B0" → "H F X, 2 B 0". */
export function spokenCode(code: string): string {
  return code.split("-").map(half => half.split("").join(" ")).join(", ");
}

/** "Nov 27, 14:02": two phones paired the same day can still be told apart. */
function pairedOn(iso: string): string {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? iso : at.toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
}

const RETIRED_WORDS: Record<RetiredReason, string> = {
  removed: "Removed",
  password_changed: "Signed out when your password changed",
  access_changed: "Signed out when your access changed",
  restored: "Signed out when this workspace was restored",
  migration: "Signed out by a Toolroll update",
  contested: "Not paired: another device used the code",
  pairing_failed: "Pairing didn't finish",
};

/**
 * The page script that follows a pairing (the QR answer and this page alike): every second it reads the session's own
 * pairing as JSON and shows the matching view — the QR (or "waiting") until a phone proves the code, then the code to
 * compare, then "saving" and "finishing on the iPhone"; any outcome reloads this page, which says it once. The countdown
 * runs from the time left when the page was drawn, so a clock that's off on this browser doesn't shorten it. It writes
 * only text (textContent) and the views' hidden flags; it never sees a secret. Listed in settings-scripts.ts.
 */
export const PHONE_PAIRING_SCRIPT =
  `(function(){var first=document.getElementById("phone-pairing");if(!first)return;` +
  `var id=first.getAttribute("data-pairing")||"";var deadline=Date.now()+Number(first.getAttribute("data-left-ms")||0);var done=false,misses=0;` +
  `function root(){return document.getElementById("phone-pairing");}` +
  `function each(sel,fn){var r=root();if(r)Array.prototype.forEach.call(r.querySelectorAll(sel),fn);}` +
  `function show(name){var r=root();if(!r)return;if(name==="scan"&&!r.querySelector('[data-view="scan"]'))name="waiting";` +
  `each("[data-view]",function(v){v.hidden=v.getAttribute("data-view")!==name;});r.setAttribute("data-shown",name);}` +
  `function leave(){if(done)return;done=true;if(location.pathname==="/settings/phone"){history.replaceState(null,"","/settings/phone#phone-pair");location.reload();}else location.replace("/settings/phone#phone-pair");}` +
  `function clock(){if(done)return;var left=Math.max(0,Math.ceil((deadline-Date.now())/1000));var m=Math.floor(left/60),s=left%60;` +
  `var words=left>0?"Expires in "+m+":"+(s<10?"0":"")+s:"This code expired.";each("[data-phone-expires]",function(e){e.textContent=words;});setTimeout(clock,1000);}` +
  `function spell(c){return c.split("-").map(function(h){return h.split("").join(" ");}).join(", ");}` +
  `function lead(n){return n&&n.trim()!==""&&n!=="iPhone"?"\\u201c"+n+"\\u201d should be showing this code:":"Your iPhone should be showing this code:";}` +
  `function apply(v){var s=v&&v.status;` +
  `if(s==="awaiting_scan"||s==="awaiting_ready")return show("scan");` +
  `if(s==="awaiting_confirm"){var c=String(v.confirmCode||"");each("[data-phone-code]",function(e){e.textContent=c;});` +
  `each("[data-mac-confirm]",function(e){e.hidden=!v.macMove;});each("[data-phone-confirm]",function(e){e.hidden=!!v.macMove;});each("[data-phone-code-spoken]",function(e){e.textContent=spell(c);});each("[data-phone-device]",function(e){e.textContent=lead(v.deviceName);});return show("code");}` +
  `if(s==="confirming")return show("confirming");if(s==="finishing")return show("finishing");leave();}` +
  `function poll(){if(done)return;if(document.hidden){setTimeout(poll,1000);return;}` +
  `fetch("/settings/phone/pairings/"+encodeURIComponent(id),{credentials:"same-origin",cache:"no-store",redirect:"manual",headers:{accept:"application/json"}})` +
  `.then(function(r){if(r.status===404||r.type==="opaqueredirect"){leave();return null;}if(!r.ok)throw 0;return r.json();})` +
  `.then(function(v){if(v===null)return;misses=0;apply(v);if(!done)setTimeout(poll,1000);})` +
  `.catch(function(){misses++;if(misses>20)return leave();setTimeout(poll,Math.min(10000,1000*misses));});}` +
  `clock();setTimeout(poll,1000);})();` +
  // The last step: while passkey setup waits on the iPhone (and no pairing is in progress), read this page every few
  // seconds and reload it once the wait is over — the passkey arrived, or the setup window closed.
  `(function(){if(!document.getElementById("phone-passkey-wait")||document.getElementById("phone-pairing"))return;var done=false,misses=0;` +
  `function check(){if(done)return;if(document.hidden){setTimeout(check,3000);return;}` +
  `fetch("/settings/phone",{credentials:"same-origin",cache:"no-store",redirect:"manual",headers:{accept:"text/html"}})` +
  `.then(function(r){if(r.type==="opaqueredirect"||!r.ok)throw 0;return r.text();})` +
  `.then(function(t){misses=0;if(t.indexOf('id="phone-passkey-wait"')<0){done=true;location.reload();return;}setTimeout(check,3000);})` +
  `.catch(function(){misses++;if(misses>20)return;setTimeout(check,Math.min(15000,3000*misses));});}` +
  `setTimeout(check,3000);})();`;

export interface PhoneSettingsDeps {
  terminalSettings?: { access: TerminalAccess; runtime: ServerRuntime };
  access: PhoneAccess;
  /** Which word this computer goes by ("this Mac" on macOS, "this computer" elsewhere); a test seam. */
  platform?: NodeJS.Platform;
}

/** What the page is drawing on: the QR (the pair POST's answer only), or a problem to say first. */
type PageOptions = { local?: boolean; problem?: string; qr?: { payload: string; pairSessionId: string; expiresAtMs: number } };

export function createPhoneSettingsHandlers(runtime: Pick<ServerRuntime, "store" | "clock" | "sendScreen" | "chromeFor" | "fastPrincipalOf">, deps: PhoneSettingsDeps) {
  const { store } = runtime;
  const mac = (deps.platform ?? process.platform) === "darwin";
  const thisMac = mac ? "this Mac" : "this computer", ThisMac = mac ? "This Mac" : "This computer";
  /** The pairing each session has open (its id, and the service it started on — a restart of phone access ends it);
   * the engine holds the pairing itself. Entries the engine no longer knows are pruned when read (L10). */
  const openPairings = new Map<string, { id: string; service: PhoneService; passkeyWindow?: string }>();

  const passwordHolds = (who: CookieWho, password: string): boolean => {
    const proved = authenticateAccount(store, who.name, password);
    return proved.ok && proved.role === "approver" && proved.generation === who.session.generation;
  };
  const hasPassword = (who: CookieWho): boolean => store.accountOf(who.name)?.passwordSet === true;
  const passwordProblem = (who: CookieWho): string => hasPassword(who) ? "Enter your Toolroll password." : "Set a password to pair a phone.";
  const runBy = (host: string): string => host === DEFAULT_RELAY_HOST ? "run by Toolroll" : "the relay this Toolroll is set up to use (TOOLROLL_RELAY_URL)";

  const outcomeInfo = (view: PairingView): { tone: "info" | "notice"; text: string } | null => {
    switch (view.status) {
      case "paired": return { tone: "info", text: view.macMove ? "Mac connected. Move a chat from the sending Mac." : "Your iPhone is paired. Open the Toolroll app to see your work." };
      case "cancelled": return { tone: "info", text: "Pairing cancelled." };
      case "expired": return { tone: "notice", text: "That pairing code expired. Pair again." };
      case "contested": return { tone: "notice", text: "Another device used this code, so pairing stopped. Pair again and keep the code to yourself." };
      case "failed": return { tone: "notice", text: view.error === null ? "Pairing didn't finish. Pair again." : `Pairing didn't finish: ${view.error} Pair again.` };
      default: return null;
    }
  };

  // Only takes access away, so the operator may end anyone's session.
  const endsAnySession = (who: CookieWho) => who.authority === "full" && store.isInstanceOperator(who.name);

  function unlockedPhones(who: CookieWho, now: Date) {
    return listPhones(store, endsAnySession(who) ? {} : { accountName: who.name }, now).flatMap(phone => {
      const { deviceId, accountName, name } = phone;
      const open = standingPasskeyLease(store, deviceId, accountName, now);
      if (!open) return [];
      return [{ name, device: deviceId, account: accountName, session: open.id, unlocked: open.provedAtMs, end: open.expiresAtMs,
        minutes: Math.ceil((open.expiresAtMs - now.getTime()) / 60_000) }];
    });
  }

  async function lockPhone(ctx: HandlerContext) {
    const who = browserCaller(ctx.who);
    const form = readForm(ctx.posted, CONSOLE_FORMS.phoneLock);
    const device = form.get("device"), session = form.get("session");
    const saved = store.transact(() => {
      const account = store.accountOf(who.name);
      if (!account || account.revokedAt !== null || account.generation !== who.session.generation || account.role !== "approver" ||
          !device || !session || form.getAll("device").length !== 1 || form.getAll("session").length !== 1) return false;
      const phone = getPairedDevice(store.handle, device);
      if (!phone || (phone.accountName !== who.name && !endsAnySession(who))) return false;
      if (standingPasskeyLease(store, device, phone.accountName, runtime.clock())?.id !== session) return false;
      clearPasskeyLeases(store, phone.accountName, device);
      return true;
    });
    if (ctx.request.headers.accept === "application/json") return respond(ctx.response, saved ? 200 : 409, "application/json", JSON.stringify({ saved }));
    if (!saved) return render(ctx.response, 409, who, { problem: "That session changed. Check the list again." });
    return redirect(ctx.response, "/settings/phone#phone-devices");
  }

  function buildPhoneView(who: CookieWho, options: PageOptions = {}): PhoneViewData {
    const access = deps.access, on = access.enabled(), service = access.service(), now = runtime.clock();
    const operator = store.isInstanceOperator(who.name);
    const passworded = hasPassword(who);
    const hostedChoice = access.hostedChoice();
    const hostedHost = hostedChoice.ok ? new URL(hostedChoice.url).host : null;
    const paths = service === null ? null : pathStates(service);
    const direct = paths?.direct ?? null, hosted: HostedPathState = paths?.hosted ?? { state: "off", superseded: false };
    const directWorks = direct !== null && direct.state === "listening" && direct.addresses.length > 0;
    const hostedWorks = hosted.state === "connected";
    const reachable = on && (directWorks || hostedWorks);

    const hostedApprovalStaleText = on && access.hostedApprovalStale()
      ? (hostedHost === null
          ? `Connecting from anywhere is off on ${thisMac} now (TOOLROLL_RELAY_URL=off).`
          : `This Toolroll's relay setting changed to ${hostedHost}. Phones connect only on ${thisMac}'s network until you approve the new relay below.`)
      : null;

    const directSummary: PhoneViewData["directSummary"] = !passworded || !on || direct === null || direct.state === "off"
      ? null
      : direct.state === "failed"
        ? {
            title: `On ${thisMac}'s network`,
            failed: {
              what: direct.port === null ? "Toolroll couldn't start listening for phones" : `Toolroll couldn't open port ${direct.port}`,
              error: (direct.error ?? "unknown error").replace(/\.+$/, ""),
              portCommand: direct.port === null ? null : "TOOLROLL_PHONE_PORT=4300 toolroll",
              hostedWorks,
            },
            firewallText: "",
          }
        : {
            title: `On ${thisMac}'s network`,
            ...(direct.addresses.length === 0
              ? { noAddressText: `${ThisMac} isn't on a network a phone can reach right now. Join Wi-Fi.` }
              : {
                  addresses: direct.addresses.map(one => ({
                    label: one.kind === "tailnet" ? "Tailscale" : "Wi-Fi / Ethernet",
                    address: direct.port === null || one.address.includes(":") ? one.address : `${one.address}:${direct.port}`,
                  })),
                }),
            tailscaleNotFound: direct.tailscale === "not_found",
            firewallText: `${mac ? "If macOS asks whether Toolroll may accept incoming connections, click Allow. " : "If a firewall asks whether Toolroll may accept incoming connections, allow it. "}Phones can't reach ${thisMac} while it's asleep.`,
          };

    const hostedHostUrl = hosted.state !== "off" ? new URL(hosted.relay).host : "";
    const hostedSummary: PhoneViewData["hostedSummary"] = !passworded || !on || direct === null
      ? null
      : hosted.state === "off"
        ? {
            offText: hostedHost !== null
              ? `Off. Your phone connects only on ${thisMac}'s network.`
              : `Off (TOOLROLL_RELAY_URL=off). Your phone connects only on ${thisMac}'s network.`,
            host: "",
            runBy: "",
            statusWords: "",
            superseded: false,
          }
        : {
            offText: null,
            host: hostedHostUrl,
            runBy: runBy(hostedHostUrl),
            statusWords: hosted.state === "connected" ? "Connected." : hosted.state === "unreachable" ? `Can't reach it right now (${hosted.error}); Toolroll keeps trying.` : "Connecting…",
            superseded: hosted.superseded === true,
          };

    const passkeys = passworded ? listPasskeys(store, who.name) : [];
    const activePasskeys = passkeys.filter(k => k.revokedAt === null);
    let lastStepSaid = false;
    const lastStepOpen = (): boolean => passworded && activePasskeys.length === 0 && isPasskeyEnrollmentOpen(service, who.name);

    const binding = bindingOf(who);
    let pair: PhoneViewData["pair"] = null;
    if (passworded) {
      const opened = openPairings.get(binding);
      let open: PairingView | null = null, restarted = false;
      if (opened !== undefined) {
        open = opened.service === service && service !== null ? pairingView(service, opened.id, binding) : null;
        if (open === null) { restarted = opened.service !== service; openPairings.delete(binding); }
      }
      const live = open !== null && ["awaiting_scan", "awaiting_ready", "awaiting_confirm", "confirming", "finishing"].includes(open.status);
      if (open !== null && live) {
        pair = {
          live: {
            pairSessionId: open.pairSessionId,
            status: open.status,
            confirmCode: open.confirmCode ?? null,
            deviceName: open.deviceName ?? null,
            leftMs: Math.max(0, open.expiresAtMs - now.getTime()),
            setsUpApprovals: activePasskeys.length === 0,
          },
          outcome: null,
          lastStepWait: false,
          reachable,
          whyNotReachable: null,
        };
      } else {
        if (open !== null) openPairings.delete(binding);
        if (open !== null && open.status !== "paired" && opened?.passkeyWindow !== undefined) closePasskeySetup(service, who.name, opened.passkeyWindow);
        const paired = options.problem === undefined && open !== null && open.status === "paired";
        let outcome: { tone: "info" | "notice"; text: string } | null = null;
        let lastStepWait = false;
        if (options.problem === undefined) {
          if (paired && lastStepOpen()) {
            outcome = { tone: "info", text: "Your iPhone is paired." };
            lastStepWait = true;
            lastStepSaid = true;
          } else if (open !== null) {
            outcome = outcomeInfo(open);
          } else if (restarted) {
            outcome = { tone: "notice", text: "Pairing stopped because phone access restarted. Pair again." };
          }
        }
        const whyNotReachable = reachable
          ? null
          : !on ? (operator ? "Turn on phone access first." : "Ask whoever runs this Toolroll to turn on phone access.")
          : hosted.state === "starting" && !directWorks ? `Connecting to ${new URL(hosted.relay).host}… Reload this page in a moment.`
          : direct !== null && direct.state === "failed" && !hostedWorks
            ? (hostedHost !== null && !access.hostedEnabled() ? "Direct connections aren't working (see above). Turn on connecting from anywhere to pair now." : `Direct connections aren't working (see above), so a phone can't reach ${thisMac} yet.`)
            : `A phone has no way to reach ${thisMac} yet. Join Wi-Fi${hostedHost !== null ? ", or connect from anywhere" : ""}.`;
        pair = { live: null, outcome, lastStepWait, reachable, whyNotReachable };
      }
    }

    const phones = listPhones(store, { accountName: who.name }, now);
    const currentPhones = phones.filter(one => one.state !== "retired");
    const retiredPhones = phones.filter(one => one.state === "retired");
    const enrollmentOpen = isPasskeyEnrollmentOpen(service, who.name);
    const windowMins = passkeyWindowMinutes(store);

    return {
      thisMac,
      ThisMac,
      on,
      operator,
      passworded,
      notOnStoreUrl: COMPANION_DOCS_URL,
      accessProblems: passworded ? access.problems() : [],
      hostedApprovalStaleText,
      directSummary,
      hostedSummary,
      hostedHost,
      hostedEnabled: access.hostedEnabled(),
      pair,
      devices: {
        unlocked: unlockedPhones(who, now),
        showSection: phones.length > 0 || passworded,
        current: currentPhones.map(phone => {
          const seen = phone.lastSeenAt === null ? "never connected" : `last connected ${relativeAge(phone.lastSeenAt, now)}`;
          const policy = phoneApprovalPolicyOf(store, phone.deviceId);
          const isMac = phone.deviceId.startsWith("mac_");
          const scope = isMac ? moveProjects(who).find(project => phone.deviceId.startsWith("mac_" + project.id + "_")) : null;
          return {
            deviceId: phone.deviceId,
            name: phone.name,
            sub: isMac ? `Mac · ${scope ? "Chat moves and replies · " + scope.path : "Project unavailable"} · ${seen}` : phone.state === "finishing"
              ? `Finishing on the iPhone… · paired ${pairedOn(phone.pairedAt)}`
              : `Paired ${pairedOn(phone.pairedAt)} · ${seen} · Approvals: ${windowChoice(policy.minutes).toLowerCase()}`,
            state: phone.state,
            minutes: Math.min(policy.minutes, 60),
            ...(options.local && !isMac ? { terminalGrants: terminalRows(who, phone.deviceId, phone.name) } : {}),
            minuteChoices: [0, policy.minutes === 15 ? 15 : 60].map(m => [String(m), windowChoice(m)] as const),
          };
        }),
        retired: retiredPhones.map(phone => ({
          deviceId: phone.deviceId,
          name: phone.name,
          sub: `${RETIRED_WORDS[phone.retiredReason ?? "removed"]} · paired ${pairedOn(phone.pairedAt)}`,
        })),
      },
      passkeys: {
        showSection: passworded && (currentPhones.some(row => !row.deviceId.startsWith("mac_")) || activePasskeys.length > 0),
        enrollmentOpen,
        lastStepSaid,
        stateText: activePasskeys.length === 0 ? "Not set up" : `${activePasskeys.length} active · ${promptLabel(windowMins)}`,
        canEnable: !enrollmentOpen && on && currentPhones.some(row => !row.deviceId.startsWith("mac_")),
        enableLabel: activePasskeys.length === 0 ? "Set up a passkey on iPhone" : "Add another passkey",
        active: activePasskeys.map((k: AccountPasskeyRow) => ({
          credentialId: k.credentialId,
          label: k.label,
          sub: k.lastUsedAt === null
            ? `Registered ${pairedOn(k.createdAt)} · not used yet`
            : `Registered ${pairedOn(k.createdAt)} · last used ${relativeAge(k.lastUsedAt, now)}`,
        })),
        promptText: promptLabel(windowMins),
        windowMinutes: windowMins,
        windowChoices: PASSKEY_PROMPTS.map(m => [String(m), promptLabel(m)] as const),
      },
    };
  }

  const render = (response: ServerResponse, status: number, who: CookieWho, options: PageOptions = {}) => {
    const data = buildPhoneView(who, options);
    const followPairing = data.pair?.live !== null || data.pair?.lastStepWait === true
      || (data.passkeys.enrollmentOpen && data.passkeys.active.length === 0);
    return runtime.sendScreen(
      response,
      status,
      settingsViewScreen("Phone", {
        kind: "settings-phone",
        data,
        said: null,
        problem: options.problem ?? null,
      }, {
        chrome: runtime.chromeFor(null, "settings"),
        sensitive: true,
        ...(followPairing ? { functional: { script: PHONE_PAIRING_SCRIPT, fetches: true } } : {}),
      }),
    );
  };

  async function phonePage(ctx: HandlerContext): Promise<void> {
    const who = browserCaller(ctx.who);
    const local = deps.terminalSettings?.runtime.fromThisComputer(ctx.request) === true;
    if (ctx.url.searchParams.get("terminals") === "1") {
      const now = runtime.clock();
      const rows = local ? listPhones(store, { accountName: who.name }, now)
        .flatMap(phone => phone.state !== "active" ? [] : terminalRows(who, phone.deviceId, phone.name).map(row => ({
          ...row, connection: phone.lastSeenAt === null ? "Never connected" : `Last connected ${relativeAge(phone.lastSeenAt, now)}`,
        }))) : [];
      ctx.response.setHeader("Cache-Control", "no-store");
      return respond(ctx.response, 200, "application/json", JSON.stringify({ unlocked: unlockedPhones(who, now), enabled: local && who.authority === "full" && store.isInstanceOperator(who.name), rows }));
    }
    return render(ctx.response, 200, who, { local });
  }

  /** GET /settings/phone/pairings/:id — this session's own pairing as JSON (PairingView), or 404 for any other. */
  async function pairingJson(ctx: HandlerContext): Promise<void> {
    const who = browserCaller(ctx.who);
    const id = ctx.url.pathname.slice("/settings/phone/pairings/".length);
    const service = deps.access.service();
    const view = service === null ? null : pairingView(service, id, bindingOf(who));
    if (view === null) return respond(ctx.response, 404, "application/json; charset=utf-8", JSON.stringify({ error: "not_found" }));
    return respond(ctx.response, 200, "application/json; charset=utf-8", JSON.stringify(checkResponse("phonePairingView", view)));
  }

  async function accessAct(ctx: HandlerContext): Promise<void> {
    const who = browserCaller(ctx.who);
    const body = readForm(ctx.posted, CONSOLE_FORMS.phoneAccess);
    if (body.getAll("password").length > 1 || body.getAll("act").length !== 1) return render(ctx.response, 400, who, { problem: "Submit one value for each field." });
    const act = body.get("act");
    if (act !== "on" && act !== "off" && act !== "hosted-on" && act !== "hosted-off") return render(ctx.response, 400, who, { problem: "Choose on or off." });
    if (body.getAll("hosted").length > 1) return render(ctx.response, 400, who, { problem: "Submit one value for each field." });
    // An installation-wide switch: an instance operator's, proved again here (the route's role gate drew the form).
    if (!store.isInstanceOperator(who.name)) return render(ctx.response, 403, who, { problem: "An instance operator turns phone access on or off." });
    if (!passwordHolds(who, body.get("password") ?? "")) return render(ctx.response, 403, who, { problem: passwordProblem(who) });
    // "on" carries the hosted choice from its checkbox; hosted-on/off change only that, and only while access is on
    // (decided inside the access queue, after any change posted before this one).
    const change = act === "on" ? { act, hosted: body.get("hosted") === "1" } as const : { act } as const;
    const applied = await deps.access.change(change, who.name, runtime.clock(), () => store.isInstanceOperator(who.name) && store.accountOf(who.name)?.generation === who.session.generation);
    if (applied === "not_on") return render(ctx.response, 409, who, { problem: "Phone access is off now. Turn it on first." });
    if (applied === "not_allowed") return render(ctx.response, 403, who, { problem: "An instance operator turns phone access on or off." });
    return redirect(ctx.response, "/settings/phone");
  }

  function moveProjects(who: CookieWho) {
    const owner = liveInstallOwner(store, runtime.clock());
    if (!owner.ok || owner.owner !== who.name || !store.isInstanceOperator(who.name) || store.isDemo()) return [];
    return store.listProjects().filter(p => store.accountCanAccess(who.name, p.path) && !protectedProject(store, p.path))
      .map(p => ({ id: canvasProjectId(p.path, canvasIdKey(store)), path: p.path }));
  }

  async function pairAct(ctx: HandlerContext): Promise<void> {
    const who = browserCaller(ctx.who);
    const body = readForm(ctx.posted, CONSOLE_FORMS.phonePair);
    if (body.getAll("password").length > 1) return render(ctx.response, 400, who, { problem: "Submit one value for each field." });
    const native = ctx.request.headers?.accept === "application/vnd.toolroll.pair+json";
    if (native && (who.authority !== "full" || !deps.terminalSettings?.runtime.fromThisComputer(ctx.request))) {
      return respond(ctx.response, 403, "application/json", JSON.stringify({ error: "Sign in on this Mac first." }));
    }
    // Pairing grants access and always requires the owner's password.
    if (!passwordHolds(who, body.get("password") ?? "")) return render(ctx.response, 403, who, { problem: passwordProblem(who) });
    const service = deps.access.service();
    if (service === null) return render(ctx.response, 409, who, { problem: "Turn on phone access first." });
    const binding = bindingOf(who);
    const started = startPairing(service, who.name, binding, who.session.generation);
    if (!started.ok) return render(ctx.response, 409, who, { problem: started.error });
    openPairings.set(binding, { id: started.qr.pairSessionId, service });
    const qrPayload = JSON.stringify(started.qr);
    const activePasskeys = listPasskeys(store, who.name).filter(k => k.revokedAt === null);
    if (native) {
      ctx.response.setHeader("Cache-Control", "no-store");
      return respond(ctx.response, 200, "application/json", JSON.stringify({ payload: qrPayload, setup: activePasskeys.length === 0 }));
    }
    return runtime.sendScreen(
      ctx.response,
      200,
      oneTimePhonePairScreen({
        chrome: runtime.chromeFor(null, "settings"),
        pairSessionId: started.qr.pairSessionId,
        thisMac,
        ThisMac,
        leftMs: Math.max(0, started.expiresAtMs - runtime.clock().getTime()),
        qrSvg: qrSvgData(qrPayload),
        qrPayload,
        moveProjects: moveProjects(who),
        setsUpApprovals: activePasskeys.length === 0,
        script: PHONE_PAIRING_SCRIPT,
      }),
    );
  }

  const pairingAct = (op: "confirm" | "cancel") => async (ctx: HandlerContext): Promise<void> => {
    const who = browserCaller(ctx.who);
    const body = readForm(ctx.posted, CONSOLE_FORMS.phonePairing);
    const pairing = body.getAll("pairing").length === 1 ? body.get("pairing") ?? "" : "";
    const binding = bindingOf(who);
    const service = deps.access.service();
    const opened = openPairings.get(binding);
    // Only this session's own open pairing, by its id, on the service it started on.
    if (service === null || pairing === "" || opened === undefined || opened.id !== pairing || opened.service !== service) {
      return refuse(ctx.response, who, 409, "That pairing isn't open any more. Pair again.", "/settings/phone");
    }
    if (op === "cancel") {
      cancelPairing(service, pairing, binding);
      return redirect(ctx.response, "/settings/phone#phone-pair");
    }
    const project = body.get("macProject") ?? undefined;
    if (project !== undefined && (body.getAll("macProject").length !== 1 || body.has("setup") ||
        !moveProjects(who).some(row => row.id === project))) {
      return render(ctx.response, 403, who, { problem: "Choose an available project and pair again." });
    }
    const confirmed = await confirmPairing(service, pairing, binding, project);
    if (!confirmed.ok) return render(ctx.response, 409, who, { problem: confirmed.error });
    // The same act opens passkey setup for this phone when the account has no passkey yet (ADR 0005) — only when the
    // form it came from said so (its line under the button and `setup=1` are drawn together), so a passkey revoked since
    // never widens a confirm that didn't disclose it. Nothing else is granted: the phone still registers through every
    // passkey check.
    const disclosed = body.getAll("setup").length === 1 && body.get("setup") === "1";
    const setup = disclosed ? openPasskeySetupForPairedPhone(service, store, who.name, who.session.generation, confirmed.deviceId) : null;
    if (setup !== null) openPairings.set(binding, { ...opened, passkeyWindow: setup.windowId });
    // Back to the pairing itself: "Finishing on the iPhone…", then the success line (U18).
    return redirect(ctx.response, "/settings/phone#phone-pair");
  };

  async function renameAct(ctx: HandlerContext): Promise<void> {
    const who = browserCaller(ctx.who);
    const body = readForm(ctx.posted, CONSOLE_FORMS.phoneRename);
    if (body.getAll("device").length !== 1 || body.getAll("name").length !== 1) return render(ctx.response, 400, who, { problem: "Submit one value for each field." });
    const name = (body.get("name") ?? "").trim();
    if (name.length === 0 || name.length > PHONE_NAME_MAX) return render(ctx.response, 400, who, { problem: `Name the phone in 1 to ${PHONE_NAME_MAX} characters.` });
    // Only the person's own phone (a teammate's is never named here, and an unknown one is the same answer).
    if (!renamePhone(store, body.get("device") ?? "", name, who.name)) return render(ctx.response, 404, who, { problem: "That phone isn't paired." });
    return redirect(ctx.response, "/settings/phone#phone-devices");
  }

  async function approvalsAct(ctx: HandlerContext): Promise<void> {
    const who = browserCaller(ctx.who);
    const body = readForm(ctx.posted, CONSOLE_FORMS.phoneApprovals);
    if (body.getAll("password").length > 1 || body.getAll("device").length !== 1 || body.getAll("minutes").length !== 1) return render(ctx.response, 400, who, { problem: "Submit one value for each field." });
    const minutes = Number(body.get("minutes"));
    if (!isPhoneApprovalWindow(minutes)) return render(ctx.response, 400, who, { problem: "Choose Ask every time, or once every 15 minutes, hour or 8 hours." });
    const deviceId = body.get("device") ?? "";
    const now = runtime.clock();
    // One transaction: the person's own live phone, read now; asking less often proved with the password typed now;
    // asking more often needs nothing. The phone's open window ends either way.
    const saved = store.transact((): "missing" | "password" | "same" | "changed" => {
      const phone = getPairedDevice(store.handle, deviceId);
      if (deviceId.startsWith("mac_") || phone === null || phone.accountName !== who.name || phone.revokedAt !== null) return "missing";
      const before = phoneApprovalPolicyOf(store, deviceId);
      if (before.minutes === minutes && before.source === "phone") return "same";
      // Asking less often — a longer window, or a fixed one made renewable — takes the password typed now.
      if (loosens(before, minutes) && !passwordHolds(who, body.get("password") ?? "")) return "password";
      setPhoneApprovalPolicy(store, { deviceId, minutes, by: who.name, via: "mac", now });
      return "changed";
    });
    if (saved === "missing") return render(ctx.response, 404, who, { problem: "That phone isn't paired." });
    if (saved === "password") return render(ctx.response, 403, who, { problem: passwordProblem(who) });
    return redirect(ctx.response, "/settings/phone#phone-devices");
  }

  async function removeAct(ctx: HandlerContext): Promise<void> {
    const who = browserCaller(ctx.who);
    const body = readForm(ctx.posted, CONSOLE_FORMS.phoneRemove);
    if (body.getAll("password").length > 1 || body.getAll("device").length !== 1) return render(ctx.response, 400, who, { problem: "Submit one value for each field." });
    if (!passwordHolds(who, body.get("password") ?? "")) return render(ctx.response, 403, who, { problem: passwordProblem(who) });
    // Only the person's own phone, removed now: its sessions end before this answers; the relay hears in the background.
    if (!removePhone(deps.access.service(), store, body.get("device") ?? "", who.name, runtime.clock())) return render(ctx.response, 404, who, { problem: "That phone isn't paired." });
    return redirect(ctx.response, "/settings/phone#phone-devices");
  }

  async function passkeyEnableAct(ctx: HandlerContext): Promise<void> {
    const who = browserCaller(ctx.who);
    const body = readForm(ctx.posted, CONSOLE_FORMS.phonePasskeyEnable);
    if (body.getAll("password").length > 1) return render(ctx.response, 400, who, { problem: "Submit one value for each field." });
    if (!passwordHolds(who, body.get("password") ?? "")) return render(ctx.response, 403, who, { problem: passwordProblem(who) });
    const service = deps.access.service();
    if (service === null) return render(ctx.response, 409, who, { problem: "Turn on phone access first." });
    if (openPasskeyEnrollment(service, who.name) === null) return render(ctx.response, 409, who, { problem: "Passkey enrollment isn't available right now." });
    return redirect(ctx.response, "/settings/phone#phone-passkeys");
  }

  async function passkeyRevokeAct(ctx: HandlerContext): Promise<void> {
    const who = browserCaller(ctx.who);
    const body = readForm(ctx.posted, CONSOLE_FORMS.phonePasskeyRevoke);
    if (body.getAll("password").length > 1 || body.getAll("credential").length !== 1) return render(ctx.response, 400, who, { problem: "Submit one value for each field." });
    if (!passwordHolds(who, body.get("password") ?? "")) return render(ctx.response, 403, who, { problem: passwordProblem(who) });
    if (!revokePasskey(store, body.get("credential") ?? "", who.name, runtime.clock(), deps.access.service())) return render(ctx.response, 404, who, { problem: "That passkey isn't active." });
    return redirect(ctx.response, "/settings/phone#phone-passkeys");
  }

  // The passkey prompt is workspace-wide (every approver's phone), so it is an instance operator's step-up: the route
  // admits only an operator, and the operator and the password are proved again inside the write, with its ledger row
  // (actor, old → new). Any change ends every open approval window, so the next approval asks under the new rule.
  async function passkeyWindowAct(ctx: HandlerContext): Promise<void> {
    const who = browserCaller(ctx.who);
    const body = readForm(ctx.posted, CONSOLE_FORMS.phonePasskeyWindow);
    if (body.getAll("password").length > 1 || body.getAll("window").length !== 1) return render(ctx.response, 400, who, { problem: "Submit one value for each field." });
    const wanted = parsePasskeyWindowMinutes(body.get("window"));
    if (wanted === null) return render(ctx.response, 400, who, { problem: "Choose Every approval, Once per 15 minutes, or Once per hour." });
    const now = runtime.clock();
    const saved = store.transact((): "operator" | "password" | "same" | "changed" => {
      if (!store.isInstanceOperator(who.name)) return "operator";
      if (!passwordHolds(who, body.get("password") ?? "")) return "password";
      const before = passkeyWindowMinutes(store);
      if (before === wanted) return "same";
      savePasskeyWindow(store, wanted);
      store.recordAction({ at: now.toISOString(), actor: who.name, repo: null, taskId: null, runId: null, action: "passkey prompt changed", outcome: "changed", source: "policy", detail: `${promptLabel(before)} → ${promptLabel(wanted)}` });
      return "changed";
    });
    if (saved === "operator") return render(ctx.response, 403, who, { problem: "An instance operator sets the passkey prompt." });
    if (saved === "password") return render(ctx.response, 403, who, { problem: passwordProblem(who) });
    if (saved === "changed") endPasskeyWindows(deps.access.service());
    return redirect(ctx.response, "/settings/phone#phone-passkeys");
  }

  function terminalPrincipal(who: CookieWho, deviceId: string) {
    const identity = store.workspaceIdentity();
    return { kind: "paired-device" as const, deviceId, accountName: who.name, workspaceId: identity.id,
      recoveryGeneration: identity.recoveryGeneration, requestFromThisComputer: false as const };
  }

  function terminalRows(who: CookieWho, deviceId: string, name: string) {
    const settings = deps.terminalSettings;
    if (deviceId.startsWith("mac_") || !settings || who.authority !== "full" || !store.isInstanceOperator(who.name)) return [];
    try {
      return settings.access.options(terminalPrincipal(who, deviceId)).map(item => ({
        ...item, device: deviceId, deviceName: name, account: who.name,
      }));
    } catch (error) {
      if (error instanceof TerminalRefusal) return []; // Pairing unfinished or phone access off.
      throw error;
    }
  }

  async function terminalGrantAct(ctx: HandlerContext) {
    const who = browserCaller(ctx.who);
    const settings = deps.terminalSettings;
    const native = ctx.request.headers?.accept === "application/json";
    const problem = (status: number, message: string) => native
      ? respond(ctx.response, status, "application/json", JSON.stringify({ error: message }))
      : render(ctx.response, status, who, { problem: message, local: settings?.runtime.fromThisComputer(ctx.request) === true });
    if (!settings || who.authority !== "full" || !settings.runtime.fromThisComputer(ctx.request))
      return problem(403, "Change terminal access on this Mac.");
    const form = readForm(ctx.posted, CONSOLE_FORMS.phoneTerminal);
    const one = (key: Parameters<typeof form.get>[0]) => {
      requireTerminal(form.getAll(key).length === 1);
      return form.get(key)!;
    };
    let badPassword = false;
    try {
      const device = one("device"), project = one("project");
      requireTerminal(!device.startsWith("mac_"));
      const level = one("level"), relay = one("relay") || null;
      const before = one("before"), revision = Number(one("revision"));
      requireTerminal(isLevel(level) && isLevel(before) && Number.isSafeInteger(revision) && String(revision) === one("revision"));
      requireTerminal(form.getAll("password").length <= 1);
      const p = terminalPrincipal(who, device);
      const edit: GrantChange = { device, project, principal: one("principal"), revision,
        before, previousRelay: one("previousRelay") || null, level, relay };
      if (form.has("exceptions")) {
        const choices = JSON.parse(one("exceptions"));
        requireTerminal(choices && typeof choices === "object" && !Array.isArray(choices));
        edit.exceptions = choices;
      }
      settings.access.change(p, edit, widening => {
        const phone = listPhones(store, { accountName: who.name }, runtime.clock()).find(item => item.deviceId === device);
        if (!phone || phone.name !== one("deviceName") || who.name !== one("account") ||
            !settings.runtime.fromThisComputer(ctx.request) || rereadBrowser(settings.runtime, ctx.request, who)?.authority !== "full") return false;
        badPassword = widening && (!hasPassword(who) || !passwordHolds(who, form.get("password") ?? ""));
        return !badPassword;
      });
    } catch {
      return badPassword ? problem(403, hasPassword(who) ? "Check your Toolroll password and try again." : "Set a Toolroll password first.")
        : problem(409, "Terminal access changed. Reload Phone settings and review your choices.");
    }
    if (native) return respond(ctx.response, 200, "application/json", JSON.stringify({ saved: true, rows: terminalRows(who, one("device"), one("deviceName")) }));
    return redirect(ctx.response, "/settings/phone#phone-devices");
  }

  return {
    registrations: handlersOf("settings", {
      "settings.phone": phonePage,
      "settings.phone-terminal": terminalGrantAct,
      "settings.phone-pairing": pairingJson,
      "settings.phone-access": accessAct,
      "settings.phone-pair": pairAct,
      "settings.phone-confirm": pairingAct("confirm"),
      "settings.phone-cancel": pairingAct("cancel"),
      "settings.phone-rename": renameAct,
      "settings.phone-lock": lockPhone,
      "settings.phone-approvals": approvalsAct,
      "settings.phone-remove": removeAct,
      "settings.phone-passkey-enable": passkeyEnableAct,
      "settings.phone-passkey-revoke": passkeyRevokeAct,
      "settings.phone-passkey-window": passkeyWindowAct,
    }),
  };
}
