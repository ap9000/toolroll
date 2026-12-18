/**
 * Direct Chat with an ACP agent (docs/every-agent-plan.md step 3): which check admits it on this computer, the models
 * that check recorded, and the turn spec the host hands to `toolroll internal acp-turn` (acp-turn.ts).
 *
 * Admission is the builders' (invoke.ts): a passed conformance check of the exact binary on a live runner of this
 * computer, not revoked, its launch's every bound file unchanged, and a model it offered. It is checked when a chat
 * starts, again right before each turn spawns, and once more inside the turn process before the agent starts.
 */
import { realpathSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, resolve, sep } from "node:path";
import { ACP_AGENTS, type AcpProviderId } from "../acp-agents.js";
import { verifyLaunch, type AcpLaunch } from "../acp-attest.js";
import type { FenceGrants } from "../agent-fence.js";
import type { LoopbackMode } from "../egress.js";
import { sameMachineHost } from "../machine-identity.js";
import type { AcpAttestation, Store } from "../store.js";

/**
 * The check that admits an ACP agent to chat here: its live attestation on a runner of this computer (a check on
 * another machine binds files there, not here), the newest when more than one runner here holds one; null when none.
 */
function localAcpAttestation(store: Pick<Store, "listRunners" | "acpAttestationFor">, provider: AcpProviderId, here: string = hostname()): AcpAttestation | null {
  let found: AcpAttestation | null = null;
  for (const runner of store.listRunners()) {
    if (runner.retiredAt !== null || !sameMachineHost(runner.host, here)) continue;
    const one = store.acpAttestationFor(provider, runner.name);
    if (one !== null && (found === null || one.id > found.id)) found = one;
  }
  return found;
}

/** The models an ACP agent offered when it passed its check on this computer; null when it has no check standing here. */
export const acpChatModels = (store: Pick<Store, "listRunners" | "acpAttestationFor">) => (provider: AcpProviderId): readonly string[] | null =>
  localAcpAttestation(store, provider)?.models ?? null;

/** The model a new chat with an ACP agent starts on when none was chosen: the first its check recorded, or "". */
export const acpChatDefaultModel = (store: Pick<Store, "listRunners" | "acpAttestationFor">, provider: AcpProviderId): string =>
  localAcpAttestation(store, provider)?.models[0] ?? "";

export type AcpChatAdmission = { ok: true; attestation: AcpAttestation } | { ok: false; error: string };

/**
 * Whether an ACP agent may chat on `model` now, in plain words with the command that fixes a refusal. Every condition
 * is read here, at the moment of use: a check revoked or replaced, a launcher or interpreter changed since the check,
 * or a model it didn't offer starts nothing.
 */
export function admitAcpChat(store: Pick<Store, "listRunners" | "acpAttestationFor">, provider: AcpProviderId, model: string): AcpChatAdmission {
  const name = ACP_AGENTS[provider].name;
  // The fix, as a command a person can run: with the model they chose, or with `<model>` and a sentence saying what goes there.
  const check = (again: boolean) => model !== "" && /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/.test(model)
    ? `Check it ${again ? "again" : "first"}: run \`toolroll agents check ${provider} --model ${model}\`.`
    : `Check it ${again ? "again" : "first"}: run \`toolroll agents check ${provider} --model <model>\`. Pick one of its models.`;
  const attestation = localAcpAttestation(store, provider);
  if (attestation === null) return { ok: false, error: `${name} hasn't passed its one-time check on this computer, so it can't chat yet. ${check(false)}` };
  if (attestation.provider !== provider) return { ok: false, error: `${name}'s check is for another agent, so nothing was started. ${check(true)}` };
  const verified = verifyLaunch(attestation.launch);
  if (!verified.ok) return { ok: false, error: `${name} changed since it was checked (${verified.problem.replace(/ — check the agent again$/, "")}), so nothing was started. ${check(true)}` };
  if (attestation.models.length === 0) return { ok: false, error: `${name} offered no models when it was checked, so it can't chat. ${check(true)}` };
  if (model === "" || !attestation.models.includes(model)) return { ok: false, error: `${name} didn't offer ${model === "" ? "that model" : model} when it was checked. Choose one it offered, or ${check(true).replace(/^Check/, "check")}` };
  return { ok: true, attestation };
}

/** What the host hands one ACP turn (a 0600 file in the turn's own folder, read once and removed by the turn). */
export type AcpTurnSpec = {
  version: 1;
  provider: AcpProviderId;
  model: string;
  prompt: string;
  /** The chat's isolated clone (realpath): the session's working directory. */
  cwd: string;
  /** The checked launch, its agent argv, and who the handshake must say it is. */
  launch: AcpLaunch;
  argv: string[];
  expect: { name: string; version: string };
  authMethod: string | null;
  /** The check that admitted it, re-read inside the turn right before the agent starts. */
  attestationId: number;
  runner: string;
  databaseFile: string;
  /** When true, an external owner (`toolroll-engine`) owns WAL checkpointing; keep Node's checkpointer off. */
  disableCheckpointer?: boolean;
  /** Direct Chat's state folder: the turn's skills folder is removed only inside it. */
  stateRoot: string;
  /** The turn's fence (fence.ts directChatAcpFence), less its network: the turn starts its own proxy. */
  fence: { fence: string[]; fenceGrants: FenceGrants };
  network: { open: boolean; hosts: string[]; loopback: LoopbackMode };
  socketRoots: string[];
  env: Record<string, string>;
  /** Whose and which project's tools this turn is prepared with (chat-tools.ts), from the chat's own records: the turn
   * prepares, records and holds them itself. Null: none. Never a secret: the turn reads those from Toolroll's store. */
  tools: { turnId: string; threadId: string; person: string; repo: string } | null;
  /** What the chat's agent writes (its clone and Git folder): a tool server never runs from or reads there. */
  untrusted: string[];
  /** What the turn owns and removes when it ends (the host removes what a killed turn left). `tools`: its tool launch
   * folder, noted by the turn once it made one. */
  owned: { temp: string; skills: string | null; tools?: string | null };
  /** One line the chat shows before the agent's answer (replay trimmed), or null. */
  notice: string | null;
};

const isText = (v: unknown): v is string => typeof v === "string";
const isTexts = (v: unknown): v is string[] => Array.isArray(v) && v.every(isText);
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** A spec read strictly: anything the host never writes reads as null. */
export function acpTurnSpecFrom(raw: unknown): AcpTurnSpec | null {
  if (!isRecord(raw) || raw["version"] !== 1) return null;
  const s = raw;
  if (!isText(s["provider"]) || !Object.hasOwn(ACP_AGENTS, s["provider"]) || !isText(s["model"]) || !isText(s["prompt"]) || !isText(s["cwd"])) return null;
  if (!isRecord(s["launch"]) || !isText(s["launch"]["file"]) || !isTexts(s["launch"]["prefix"]) || !Array.isArray(s["launch"]["bindings"]) || !isTexts(s["argv"])) return null;
  if (!isRecord(s["expect"]) || !isText(s["expect"]["name"]) || !isText(s["expect"]["version"]) || !(s["authMethod"] === null || isText(s["authMethod"]))) return null;
  if (!Number.isSafeInteger(s["attestationId"]) || !isText(s["runner"]) || !isText(s["databaseFile"]) || !isText(s["stateRoot"])) return null;
  if (!(s["disableCheckpointer"] === undefined || typeof s["disableCheckpointer"] === "boolean")) return null;
  if (!isRecord(s["fence"]) || !isTexts(s["fence"]["fence"]) || !isRecord(s["fence"]["fenceGrants"])) return null;
  const net = s["network"];
  if (!isRecord(net) || typeof net["open"] !== "boolean" || !isTexts(net["hosts"]) || !isText(net["loopback"]) || !isTexts(s["socketRoots"])) return null;
  if (!isRecord(s["env"]) || !Object.values(s["env"]).every(isText)) return null;
  const tools = s["tools"];
  if (!(tools === null || (isRecord(tools) && isText(tools["turnId"]) && isText(tools["threadId"]) && isText(tools["person"]) && isText(tools["repo"]))) || !isTexts(s["untrusted"])) return null;
  if (!isRecord(s["owned"]) || !isText(s["owned"]["temp"]) || !(s["owned"]["skills"] === null || isText(s["owned"]["skills"])) || !(s["owned"]["tools"] === undefined || s["owned"]["tools"] === null || isText(s["owned"]["tools"])) || !(s["notice"] === null || isText(s["notice"]))) return null;
  return s as unknown as AcpTurnSpec;
}

/** Remove what this turn owns, only where the host said and only the shapes it makes (a temp folder of its own, the
 * turn's skills folder, its tool launch folder): never anything a spec could point elsewhere. */
export function removeAcpTurnOwned(owned: AcpTurnSpec["owned"], stateRoot: string | null): void {
  const temp = owned.temp === "" ? null : resolve(owned.temp);
  if (temp !== null && dirname(temp) === tmpdirReal() && basename(temp).startsWith("so-net-")) { try { rmSync(temp, { recursive: true, force: true }); } catch {} }
  const tools = owned.tools === undefined || owned.tools === null || owned.tools === "" ? null : resolve(owned.tools);
  if (tools !== null && dirname(tools) === tmpdirReal() && basename(tools).startsWith("so-tools-")) { try { rmSync(tools, { recursive: true, force: true }); } catch {} }
  const skills = owned.skills === null || owned.skills === "" ? null : resolve(owned.skills);
  if (skills !== null && stateRoot !== null && skills.startsWith(resolve(stateRoot, "direct-chat", "skills") + sep)) { try { rmSync(skills, { recursive: true, force: true }); } catch {} }
}
function tmpdirReal(): string {
  try { return realpathSync(tmpdir()); } catch { return tmpdir(); }
}
