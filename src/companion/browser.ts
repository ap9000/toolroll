/**
 * Companion RPC handlers for the Shared Human + Agent Browser (`browser.v1`, ADR 0007).
 *
 * Approver-only (Gate 1 before and after every call), Noise E2EE over the companion daemon. Every act here is a
 * person's: input, navigation and fills need the session taken over (`takeover_required`), which pauses agents.
 *  - browser.profiles {}                              isolated profiles, active sessions, 1Password availability
 *  - browser.open {profile?, url?}                    open or focus a profile session
 *  - browser.frame {session, quality?}                latest compressed JPEG frame + host-verified URL/origin/takeover
 *  - browser.input {session, kind, ...}               human tap / scroll / text (secure?) / key / navigate / back / forward / reload
 *  - browser.takeover {session, active?, close?}      take over from agent, hand back, or close session
 *  - browser.credentials {session}                    1Password logins matching the tab's CDP-verified origin (metadata only)
 *  - browser.credential.fill {session, itemId, field} host-side 1Password injection via CDP (zero secret bytes over wire)
 */

import { scanForSecrets } from "../evidence.js";
import { authorizePhoneChange, PhoneProofRequired, signedPhoneAct, phoneAct } from "./phone-policy.js";
import { provePhoneSecret } from "./passkey-gate.js";
import { MAX_LOGICAL_UNARY_RESPONSE_BYTES } from "./framing.js";
import { BrowserControlManager, type BrowserControlDeps, type BrowserHumanInput } from "../browser-control.js";
import { CredentialBroker, type CredentialBrokerDeps, type CredentialField } from "../credential-broker.js";
import type { ServerRuntime } from "../server/runtime.js";
import { deviceActors, EngineError, refuse } from "../engine-service.js";
import type { PairedDevicePrincipal } from "./daemon.js";

export interface CompanionBrowserHandlers {
  call: (principal: PairedDevicePrincipal, method: string, params: Record<string, unknown>) => Promise<unknown>;
  closeAll: () => void;
}

type CompanionBrowserRuntime = Pick<ServerRuntime, "store" | "managedRepos" | "clock" | "visible">;

export interface CompanionBrowserDeps {
  runtime: CompanionBrowserRuntime;
  manager?: BrowserControlManager;
  browser?: BrowserControlDeps;
  credentials?: CredentialBroker;
  credentialDeps?: CredentialBrokerDeps;
  onMutated?: () => void;
}

const err = (code: string, message: string): Error => new EngineError(code, message);

export function createCompanionBrowser(deps: CompanionBrowserDeps): CompanionBrowserHandlers {
  const { runtime } = deps;
  const store = runtime.store;
  const manager = deps.manager ?? new BrowserControlManager({
    ...deps.browser,
    onUpdated: () => {
      deps.browser?.onUpdated?.();
      deps.onMutated?.();
    },
  });
  const broker = deps.credentials ?? new CredentialBroker(deps.credentialDeps);

  const gate = deviceActors(runtime);
  function requireApprover(principal: PairedDevicePrincipal): void {
    gate.admit(principal);
    gate.approver(principal, "Only approvers can control remote browser sessions.");
    // The shared browser is instance-wide (any project's sites and the 1Password sign-ins for them), so an account
    // limited to some projects is refused here, as the web refuses it (route-table.ts SHARED_BROWSER, limited: "deny").
    // Every RPC runs this, the fill's re-check at fill time included.
    if (runtime.store.accountOf(principal.accountName)?.projects !== null) refuse("not_approver", "The shared browser needs an account with access to every project.");
  }

  function parseHumanInput(params: Record<string, unknown>): BrowserHumanInput {
    const kind = params["kind"];
    switch (kind) {
      case "tap": {
        const x = params["x"], y = params["y"];
        if (typeof x !== "number" || !Number.isFinite(x) || typeof y !== "number" || !Number.isFinite(y)) {
          throw err("invalid_params", "tap requires finite x and y in 0..1");
        }
        return { kind: "tap", x, y };
      }
      case "scroll": {
        const x = params["x"], y = params["y"], deltaY = params["deltaY"];
        if (typeof x !== "number" || !Number.isFinite(x) || typeof y !== "number" || !Number.isFinite(y) || typeof deltaY !== "number" || !Number.isFinite(deltaY)) {
          throw err("invalid_params", "scroll requires finite x, y, and deltaY");
        }
        return { kind: "scroll", x, y, deltaY };
      }
      case "text": {
        const text = params["text"];
        if (typeof text !== "string" || text.length === 0 || text.length > 4_000) {
          throw err("invalid_params", "text must be 1..4000 characters");
        }
        return { kind: "text", text, secure: params["secure"] === true };
      }
      case "key": {
        const key = params["key"];
        if (typeof key !== "string" || !/^[A-Za-z0-9]{1,20}$/.test(key)) {
          throw err("invalid_params", "key must be a valid key name");
        }
        return { kind: "key", key };
      }
      case "navigate": {
        const url = params["url"];
        if (typeof url !== "string" || url.trim().length === 0 || url.length > 2_000) {
          throw err("invalid_params", "url is required");
        }
        return { kind: "navigate", url };
      }
      case "back":
      case "forward":
      case "reload":
        return { kind };
      default:
        throw err("invalid_params", "Unknown browser input kind.");
    }
  }

  async function dispatch(principal: PairedDevicePrincipal, method: string, params: Record<string, unknown>): Promise<unknown> {
    requireApprover(principal);
    phoneAct(method, params);
    const secret = () => {
      const stands = provePhoneSecret(store, principal, null, method, params, runtime.clock());
      if (!stands) refuse("update_required", "Update the iPhone app to confirm this secret.");
      store.transact(() => stands.spend(runtime.clock()));
      return () => { requireApprover(principal); if (!stands()) refuse("standing_revoked", "Access changed."); };
    };
    switch (method) {
      case "browser.profiles":
        return { profiles: manager.listProfiles("human"), onePasswordAvailable: broker.isAvailable() };
      case "browser.open": {
        const profile = typeof params["profile"] === "string" ? params["profile"] : undefined;
        const url = typeof params["url"] === "string" && params["url"].trim() !== "" ? params["url"] : undefined;
        const use = store.transact(() => authorizePhoneChange(store, principal, method, params, null, runtime.clock()));
        const session = await manager.openSession({ ...(profile ? { profile } : {}), ...(url ? { url } : {}) }, "human");
        use?.committed(runtime.clock());
        return { session };
      }
      case "browser.frame": {
        const session = typeof params["session"] === "string" ? params["session"] : "";
        const quality = typeof params["quality"] === "number" ? params["quality"] : 60;
        if (!session) throw err("invalid_params", "session is required");
        return { frame: await manager.frame(session, quality, "human") };
      }
      case "browser.input": {
        const sessionId = typeof params["session"] === "string" ? params["session"] : "";
        if (!sessionId) throw err("invalid_params", "session is required");
        const input = parseHumanInput(params);
        manager.requireTakeover(sessionId);
        if (input.kind === "text" && params.secretProof) {
          const check = secret();
          check();
          const session = await manager.humanInput(sessionId, { ...input, secure: true }, check);
          check();
          return { session };
        }
        const sensitive = input.kind === "text" && (input.secure || signedPhoneAct(params) || scanForSecrets(input.text).length > 0) ||
          input.kind === "key" && !/^(Enter|Tab|Escape|Arrow(Up|Down|Left|Right)|Home|End|PageUp|PageDown)$/.test(input.key);
        let use: ReturnType<typeof authorizePhoneChange> = undefined;
        const authorize = () => store.transact(() => authorizePhoneChange(store, principal, method, params, null, runtime.clock(), sensitive));
        const check = () => {
          requireApprover(principal);
          use ??= authorize();
          if (!use?.valid(runtime.clock())) throw new PhoneProofRequired(true);
        };
        if (input.kind !== "text" || sensitive) check();
        const session = input.kind === "text" && !sensitive
          ? (await manager.ordinaryText(sessionId, input.text, check)) ?? await manager.humanInput(sessionId, { ...input, secure: true }, check)
          : await manager.humanInput(sessionId, input.kind === "text" ? { ...input, secure: true } : input, check);
        if (!session) throw err("refused", "Couldn't send input to the browser.");
        (use as ReturnType<typeof authorizePhoneChange>)?.committed(runtime.clock());
        return { session };
      }
      case "browser.takeover": {
        const sessionId = typeof params["session"] === "string" ? params["session"] : "";
        if (!sessionId) throw err("invalid_params", "session is required");
        if (params["close"] === true) {
          const closed = manager.closeSession(sessionId);
          return { closed };
        }
        const active = params["active"] !== false;
        const reason = typeof params["reason"] === "string" ? params["reason"].slice(0, 120) : null;
        const session = manager.setTakeover(sessionId, active, reason);
        return { session };
      }
      case "browser.credentials": {
        const sessionId = typeof params["session"] === "string" ? params["session"] : "";
        if (!sessionId) throw err("invalid_params", "session is required");
        const check = secret();
        const origin = await manager.verifiedOrigin(sessionId, "human");
        check();
        const items = origin ? await broker.listMatching(origin) : [];
        check();
        return { origin, available: broker.isAvailable(), items };
      }
      case "browser.credential.fill": {
        const sessionId = typeof params["session"] === "string" ? params["session"] : "";
        const itemId = typeof params["itemId"] === "string" ? params["itemId"] : "";
        const fieldRaw = params["field"];
        const field: CredentialField | null = fieldRaw === "username" || fieldRaw === "password" || fieldRaw === "otp" ? fieldRaw : null;
        if (!sessionId || !itemId || field === null) throw err("invalid_params", "session, itemId, and field (username|password|otp) are required");
        manager.requireTakeover(sessionId);
        const check = secret();
        const res = await manager.fillCredential(sessionId, itemId, field, broker, "human", check);
        check();
        store.recordAction({
          at: runtime.clock().toISOString(), actor: principal.accountName, repo: null, taskId: null, runId: null,
          action: "1Password credential filled in remote browser", outcome: "filled", source: "work",
          detail: `${field} on ${res.origin} · device ${principal.deviceId}`,
        });
        return res;
      }
      default:
        throw err("invalid_params", "Unknown browser method.");
    }
  }

  return {
    call: async (principal, method, params) => {
      const result = await gate.as(principal, () => dispatch(principal, method, params));
      gate.admit(principal);
      if (Buffer.byteLength(JSON.stringify({ ok: true, result })) > MAX_LOGICAL_UNARY_RESPONSE_BYTES) {
        throw err("too_large", "That browser frame was too large to send at once.");
      }
      return result;
    },
    closeAll: () => manager.closeAll(),
  };
}
