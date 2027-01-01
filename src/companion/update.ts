/**
 * Paired-device Toolroll update RPCs (`update.status.v1`, `update.start.v1`, `update.cancel.v1`, `update.rollback.v1`),
 * with exact-attempt passkey binding (triage A51).
 *
 * Security invariants:
 * - Standing instance operators only: device standing (`companion_paired_device`, recovery generation,
 *   account credential generation) and `store.isInstanceOperator(accountName)` are verified on every call,
 *   and re-verified inside the transaction that consumes the passkey challenge.
 * - Every mutating RPC requires a fresh, single-use `update` WebAuthn passkey assertion bound to the exact
 *   action, escalate flag, attemptId (active attempt for escalate/cancel, completed attempt for rollback,
 *   prior saved journal id for fresh start), versions, `when`, and `at`, re-checked against fresh status
 *   in one transaction. Approvals windows (leases) are unconditionally refused.
 * - The bound attemptId is passed into `update-actions.ts` -> `toolroll-update.ts` and re-verified under
 *   `updateStateLock` / `worker.sqlite` lock so a TOCTOU swap after passkey consumption can never apply
 *   attempt N's approval to attempt N+1.
 */

import { dirname } from "node:path";
import { checkUpdateResponse, ENGINE_API_VERSION, type UpdateActed, type UpdateStatusRead } from "../contracts/engine-api.js";
import { updateActDeps } from "../server/engine-api.js";
import type { ServerRuntime } from "../server/runtime.js";
import { readRuntimeUpdate } from "../toolroll-update.js";
import { cancelUpdate, requestUpdate, rollbackUpdate, type UpdateActResult } from "../update-actions.js";
import { updateStatus } from "../update-status.js";
import { PACKAGE_VERSION } from "../version.js";
import type { PairedDevicePrincipal } from "./daemon.js";
import { sessionRequested, verifyPasskeyAction, type PasskeyAssertionProof } from "./passkey-gate.js";
import { deviceAccountStands, getPairedDevice, getPasskeyChallenge } from "./store.js";
import {
  PASSKEY_ORIGIN,
  PASSKEY_RP_ID,
  passkeyProofDetail,
  updateBindingForStatus,
  type UpdatePasskeyAction,
  type WebAuthnAssertionPayload,
} from "./webauthn.js";

type CompanionUpdateErrorCode =
  | "not_operator"
  | "standing_revoked"
  | "passkey_required"
  | "stale"
  | "invalid_params"
  | "unavailable";

class CompanionUpdateError extends Error {
  constructor(readonly code: CompanionUpdateErrorCode, message: string) {
    super(message);
  }
}

export interface CompanionUpdateHandlers {
  status: (principal: PairedDevicePrincipal) => UpdateStatusRead;
  start: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => Promise<UpdateActed>;
  cancel: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => UpdateActed;
  rollback: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => Promise<UpdateActed>;
}

type CompanionUpdateRuntime = Pick<ServerRuntime, "store" | "clock" | "options">;

export interface CompanionUpdateDeps {
  runtime: CompanionUpdateRuntime;
  onMutated?: () => void;
  rpId?: string;
  expectedOrigin?: string;
}

function parseAssertion(raw: unknown): WebAuthnAssertionPayload | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const credentialId = obj["credentialId"];
  const clientDataJSON = obj["clientDataJSON"];
  const authenticatorData = obj["authenticatorData"];
  const signature = obj["signature"];
  const userHandle = obj["userHandle"];
  if (
    typeof credentialId !== "string" || credentialId.length === 0 ||
    typeof clientDataJSON !== "string" || clientDataJSON.length === 0 ||
    typeof authenticatorData !== "string" || authenticatorData.length === 0 ||
    typeof signature !== "string" || signature.length === 0 ||
    typeof userHandle !== "string" || userHandle.length === 0
  ) {
    return null;
  }
  return { credentialId, clientDataJSON, authenticatorData, signature, userHandle };
}

function latestJournalIdOf(stateDir: string): string | null {
  try { return readRuntimeUpdate(stateDir)?.id ?? null; } catch { return null; }
}

export function createCompanionUpdate(deps: CompanionUpdateDeps): CompanionUpdateHandlers {
  const { runtime } = deps;
  const { store } = runtime;
  const rpId = deps.rpId ?? PASSKEY_RP_ID;
  const expectedOrigin = deps.expectedOrigin ?? PASSKEY_ORIGIN;
  const current = (): string => runtime.options.updates?.current ?? PACKAGE_VERSION;

  function stateLocation(): { stateDir: string; databaseFile: string } {
    const databaseFile = store.databaseFile();
    if (databaseFile === null || databaseFile === "" || databaseFile === ":memory:") {
      throw new CompanionUpdateError("unavailable", "Updates aren't available on this Mac.");
    }
    return { stateDir: dirname(databaseFile), databaseFile };
  }

  function standsOperator(principal: PairedDevicePrincipal): { accountName: string; stateDir: string; databaseFile: string } {
    const identity = store.workspaceIdentity();
    const device = getPairedDevice(store.handle, principal.deviceId);
    const account = store.accountOf(principal.accountName);
    if (
      device === null ||
      device.revokedAt !== null ||
      device.activatedAt === null ||
      device.accountName !== principal.accountName ||
      principal.workspaceId !== identity.id ||
      principal.recoveryGeneration !== identity.recoveryGeneration ||
      device.recoveryGeneration !== identity.recoveryGeneration ||
      account === null ||
      !deviceAccountStands(device, account)
    ) {
      throw new CompanionUpdateError("standing_revoked", "This iPhone is no longer paired or your account changed.");
    }
    if (!store.isInstanceOperator(device.accountName)) {
      throw new CompanionUpdateError("not_operator", "Only an instance operator can manage Toolroll updates.");
    }
    return { accountName: device.accountName, ...stateLocation() };
  }

  function readStatus(stateDir: string, now: Date): UpdateStatusRead {
    return checkUpdateResponse("updateStatus", updateStatus({ stateDir, current: current(), now }));
  }

  function requireLiveProof(principal: PairedDevicePrincipal, params: Record<string, unknown>): PasskeyAssertionProof {
    if (params["useFreshSession"] === true) {
      throw new CompanionUpdateError("passkey_required", "Toolroll updates always require a fresh passkey confirmation.");
    }
    const challenge = params["challenge"];
    const assertion = parseAssertion(params["assertion"]);
    if (typeof challenge !== "string" || challenge.length === 0 || assertion === null) {
      throw new CompanionUpdateError("passkey_required", "Confirm with your passkey to manage Toolroll updates.");
    }
    return {
      kind: "assertion",
      deviceId: principal.deviceId,
      challenge,
      assertion,
      rpId,
      expectedOrigin,
    };
  }

  /**
   * Re-checks standing operator authority inside a single SQLite transaction, derives the exact binding
   * against fresh disk status (including exact attemptId), verifies and consumes the single-use `update`
   * passkey challenge (never starting a lease), and records the proof in the action ledger.
   */
  function authorizeUpdate(
    principal: PairedDevicePrincipal,
    action: UpdatePasskeyAction,
    params: Record<string, unknown>,
  ) {
    standsOperator(principal);
    const hasAssertion = params["assertion"] !== undefined && !sessionRequested(params);
    const proof = hasAssertion ? requireLiveProof(principal, params) : null;
    return store.transact(() => {
      const { accountName, stateDir, databaseFile } = standsOperator(principal);
      const now = runtime.clock();
      const runningVersion = current();
      const status = readStatus(stateDir, now);
      const latestJournalId = latestJournalIdOf(stateDir);
      const derived = updateBindingForStatus({ ...status, current: runningVersion, latestJournalId }, action, params);
      if (!derived.ok) {
        throw new CompanionUpdateError(derived.code, derived.message);
      }
      if (proof !== null) {
        const verified = verifyPasskeyAction(store, {
          accountName,
          repo: null,
          anyProject: true,
          verb: "update",
          expectedBinding: derived.binding,
          proof,
          now,
        });
        if (!verified.ok) {
          if (verified.code === "device_revoked") {
            throw new CompanionUpdateError("standing_revoked", verified.message);
          }
          if (verified.code === "not_an_approver") {
            throw new CompanionUpdateError("not_operator", verified.message);
          }
          if (verified.code === "binding_mismatch") {
            const row = getPasskeyChallenge(store.handle, proof.challenge);
            let storedAction: unknown;
            try { storedAction = row === null ? undefined : (JSON.parse(row.bindingJson) as { action?: unknown }).action; } catch { storedAction = undefined; }
            if (storedAction !== undefined && storedAction !== action) {
              throw new CompanionUpdateError("passkey_required", "That passkey challenge belongs to a different update action.");
            }
            throw new CompanionUpdateError("stale", "Update state changed since you confirmed. Refresh and try again.");
          }
          throw new CompanionUpdateError("passkey_required", verified.message);
        }
        store.recordAction({
          at: now.toISOString(),
          actor: accountName,
          repo: null,
          taskId: null,
          runId: null,
          action: `toolroll update ${action}`,
          outcome: "passkey",
          source: "request",
          detail: passkeyProofDetail({
            at: now,
            generation: verified.accountGeneration,
            digest: `${derived.binding.from}->${derived.binding.to}@${derived.binding.attemptId ?? "new"}`,
            verb: "update",
            credentialId: verified.credentialId,
            pairedDeviceId: verified.deviceId,
            be: verified.be,
            bs: verified.bs,
          }),
        });
      } else {
        store.recordAction({
          at: now.toISOString(),
          actor: accountName,
          repo: null,
          taskId: null,
          runId: null,
          action: `toolroll update ${action}`,
          outcome: "paired-device",
          source: "request",
          detail: `device ${principal.deviceId} · ${derived.binding.from}->${derived.binding.to}@${derived.binding.attemptId ?? "new"}`,
        });
      }
      return { accountName, stateDir, databaseFile, now, binding: derived.binding };
    });
  }

  function acted(stateDir: string, now: Date, result: UpdateActResult): UpdateActed {
    if (!result.ok && result.error === "stale") {
      throw new CompanionUpdateError("stale", result.message);
    }
    deps.onMutated?.();
    const error = result.ok ? null : (result.error === "stale" ? "busy" : result.error);
    return checkUpdateResponse("updateActed", {
      version: ENGINE_API_VERSION,
      ok: result.ok,
      error,
      message: result.message,
      status: readStatus(stateDir, now),
    });
  }

  return {
    status: principal => {
      const { stateDir } = standsOperator(principal);
      return readStatus(stateDir, runtime.clock());
    },

    start: async (principal, params) => {
      const { accountName, stateDir, databaseFile, now, binding } = authorizeUpdate(principal, "start", params);
      const actDeps = updateActDeps({
        stateDir,
        databaseFile,
        actor: accountName,
        now,
        ...(runtime.options.updates === undefined ? {} : { updates: runtime.options.updates }),
      });
      if (binding.escalate && !binding.attemptId) {
        throw new CompanionUpdateError("stale", "Escalating a waiting update requires its exact attempt id.");
      }
      const result = await requestUpdate(actDeps, {
        when: binding.when ?? "now",
        at: binding.at,
        version: binding.to,
        escalate: binding.escalate,
        ...(binding.escalate
          ? { expectedAttemptId: binding.attemptId! }
          : { expectedPriorId: binding.attemptId }),
      });
      return acted(stateDir, now, result);
    },

    cancel: (principal, params) => {
      const { stateDir, now, binding } = authorizeUpdate(principal, "cancel", params);
      const result = cancelUpdate({ stateDir, now }, { expectedAttemptId: binding.attemptId! });
      return acted(stateDir, now, result);
    },

    rollback: async (principal, params) => {
      const { accountName, stateDir, databaseFile, now, binding } = authorizeUpdate(principal, "rollback", params);
      const actDeps = updateActDeps({
        stateDir,
        databaseFile,
        actor: accountName,
        now,
        ...(runtime.options.updates === undefined ? {} : { updates: runtime.options.updates }),
      });
      const result = await rollbackUpdate(actDeps, { expectedAttemptId: binding.attemptId! });
      return acted(stateDir, now, result);
    },
  };
}
