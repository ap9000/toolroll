/**
 * Companion RPC handlers for the Shared Human + Agent Browser (`browser.v1`, ADR 0007).
 *
 * Approver-only, Noise E2EE over the companion daemon:
 *  - browser.profiles {}                              isolated profiles, active sessions, 1Password availability
 *  - browser.open {profile?, url?}                    open or focus a profile session
 *  - browser.frame {session, quality?}                latest compressed JPEG frame + host-verified URL/origin/takeover
 *  - browser.input {session, kind, ...}               human tap / scroll / text / key / navigate / back / forward / reload
 *  - browser.takeover {session, active?, close?}      take over from agent, hand back, or close session
 *  - browser.credentials {session}                    1Password logins matching the tab's CDP-verified origin (metadata only)
 *  - browser.credential.fill {session, itemId, field} host-side 1Password injection via CDP (zero secret bytes over wire)
 */

import { MAX_LOGICAL_UNARY_RESPONSE_BYTES } from "./framing.js";
import { BrowserControlManager, type BrowserControlDeps, type BrowserHumanInput } from "../browser-control.js";
import { CredentialBroker, type CredentialBrokerDeps, type CredentialField } from "../credential-broker.js";
import { verifyApproverStanding } from "../principal.js";
import type { ServerRuntime } from "../server/runtime.js";
import { requestContext } from "../server/request-context.js";
import { deviceAccountStands, getPairedDevice } from "./store.js";
import type { PairedDevicePrincipal } from "./daemon.js";

export interface CompanionBrowserHandlers {
  call: (principal: PairedDevicePrincipal, method: string, params: Record<string, unknown>) => Promise<unknown>;
  closeAll: () => void;
}

export type CompanionBrowserRuntime = Pick<ServerRuntime, "store" | "managedRepos" | "clock">;

export interface CompanionBrowserDeps {
  runtime: CompanionBrowserRuntime;
  manager?: BrowserControlManager;
  browser?: BrowserControlDeps;
  credentials?: CredentialBroker;
  credentialDeps?: CredentialBrokerDeps;
  onMutated?: () => void;
}

const err = (code: string, message: string): Error => Object.assign(new Error(message), { code });

export function createCompanionBrowser(deps: CompanionBrowserDeps): CompanionBrowserHandlers {
  const { runtime } = deps;
  const store = runtime.store;
  const manager = deps.manager ?? new BrowserControlManager({
    ...(deps.browser ?? {}),
    onUpdated: () => {
      deps.browser?.onUpdated?.();
      deps.onMutated?.();
    },
  });
  const broker = deps.credentials ?? new CredentialBroker(deps.credentialDeps);

  function stands(principal: PairedDevicePrincipal): boolean {
    const device = getPairedDevice(store.handle, principal.deviceId);
    const identity = store.workspaceIdentity();
    if (device === null || device.revokedAt !== null || device.activatedAt === null || device.recoveryGeneration !== identity.recoveryGeneration
      || device.accountName !== principal.accountName || identity.recoveryGeneration !== principal.recoveryGeneration) return false;
    return deviceAccountStands(device, store.accountOf(principal.accountName));
  }

  function requireApprover(principal: PairedDevicePrincipal): void {
    if (!stands(principal)) throw err("standing_revoked", "This iPhone is no longer paired.");
    const account = store.accountOf(principal.accountName);
    if (account === null || account.revokedAt !== null) throw err("standing_revoked", "This iPhone is no longer paired.");
    if (account.role !== "approver") throw err("not_approver", "Only approvers can control remote browser sessions.");
    const verified = verifyApproverStanding(store, principal.accountName, account.generation, runtime.managedRepos());
    if (!verified.ok) throw err("not_approver", "Only approvers can control remote browser sessions.");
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
        return { kind: "text", text };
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
    switch (method) {
      case "browser.profiles":
        return { profiles: manager.listProfiles(), onePasswordAvailable: broker.isAvailable() };
      case "browser.open": {
        const profile = typeof params["profile"] === "string" ? params["profile"] : undefined;
        const url = typeof params["url"] === "string" && params["url"].trim() !== "" ? params["url"] : undefined;
        const session = await manager.openSession({ ...(profile ? { profile } : {}), ...(url ? { url } : {}) });
        return { session };
      }
      case "browser.frame": {
        const session = typeof params["session"] === "string" ? params["session"] : "";
        const quality = typeof params["quality"] === "number" ? params["quality"] : 60;
        if (!session) throw err("invalid_params", "session is required");
        return { frame: await manager.frame(session, quality) };
      }
      case "browser.input": {
        const sessionId = typeof params["session"] === "string" ? params["session"] : "";
        if (!sessionId) throw err("invalid_params", "session is required");
        const input = parseHumanInput(params);
        const session = await manager.humanInput(sessionId, input);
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
        const frame = await manager.frame(sessionId, 30);
        const items = frame.origin ? await broker.listMatching(frame.origin) : [];
        return { origin: frame.origin, available: broker.isAvailable(), items };
      }
      case "browser.credential.fill": {
        const sessionId = typeof params["session"] === "string" ? params["session"] : "";
        const itemId = typeof params["itemId"] === "string" ? params["itemId"] : "";
        const fieldRaw = params["field"];
        const field: CredentialField | null = fieldRaw === "username" || fieldRaw === "password" || fieldRaw === "otp" ? fieldRaw : null;
        if (!sessionId || !itemId || field === null) throw err("invalid_params", "session, itemId, and field (username|password|otp) are required");
        const res = await manager.fillCredential(sessionId, itemId, field, broker);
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
      const result = await requestContext.run({ csrf: "", returnTo: "/", actor: principal.accountName }, () => dispatch(principal, method, params));
      if (!stands(principal)) throw err("standing_revoked", "This iPhone is no longer paired.");
      if (Buffer.byteLength(JSON.stringify({ ok: true, result })) > MAX_LOGICAL_UNARY_RESPONSE_BYTES) {
        throw err("too_large", "That browser frame was too large to send at once.");
      }
      return result;
    },
    closeAll: () => manager.closeAll(),
  };
}
