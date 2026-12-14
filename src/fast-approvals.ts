/** Fast is a reversible selection of existing approval settings. It grants no new kind of approval. */
import { createHash } from "node:crypto";
import { z } from "zod";
import { currentActor } from "./actor.js";
import { clearPasskeyLeases, passkeyApprovalWindowMinutes, setPasskeyApprovalWindowMinutes, setPhoneApprovalPolicy } from "./companion/passkey-gate.js";
import { listPhones } from "./companion/store.js";
import { leadPlanApprovalSetting, setLeadPlanApproval } from "./lead-plan-approval.js";
import { ownerModeSetting } from "./owner-mode.js";
import { activeRemote } from "./remote-run.js";
import { releaseApprovalSetting, setReleaseApproval } from "./release-auto.js";
import type { Store } from "./store.js";

const ACTION = "Fast approvals changed";
const workspaceWindow = z.union([z.literal(0), z.literal(15), z.literal(60)]);
const phoneWindow = z.union([workspaceWindow, z.literal(480)]);
const snapshot = z.object({
  workspace: workspaceWindow,
  phones: z.array(z.object({ id: z.string(), paired: z.string(), minutes: phoneWindow, fixed: z.boolean() })),
  projects: z.array(z.object({ repo: z.string(), added: z.string().nullable(), lead: z.boolean(), green: z.boolean() })),
});
type Snapshot = z.infer<typeof snapshot>;
export type FastApprovalView = {
  on: boolean; digest: string; projects: string[]; phones: number; problem: string | null;
  restore: string | null;
};
type Context = { by: string; now: Date; projects: () => readonly string[]; visible: (repo: string) => boolean };

function state(store: Store, { by, now, projects, visible }: Context) {
  const actor = currentActor();
  if (actor?.lead || actor?.grok || (actor && actor.account !== by) || activeRemote() !== null || store.isDemo() || !store.isInstanceOperator(by)) return null;
  const last = store.handle.prepare("SELECT id, actor, outcome, detail FROM action_ledger WHERE task_id IS NULL AND repo IS NULL AND action = ? ORDER BY id DESC LIMIT 1").get(ACTION);
  const on = last?.["outcome"] === "on";
  if (last && !on && last["outcome"] !== "off") throw Error("Unreadable Fast setting");
  const prior = on ? snapshot.parse(JSON.parse(String(last!["detail"]))) : null;
  const mode = ownerModeSetting(store, now);
  const known = new Map(store.listProjects().map(p => [p.path, p]));
  const repos = [...new Set(projects())].filter(repo => visible(repo) && store.accountCanAccess(by, repo)).sort();
  const current: Snapshot = {
    workspace: passkeyApprovalWindowMinutes(store),
    // A phone without its own choice follows the workspace. Keep it fixed, not renewable.
    phones: listPhones(store, { accountName: by, now }).flatMap(phone => {
      if (phone.state !== "active") return [];
      const row = store.handle.prepare("SELECT window_minutes FROM phone_approval_policy WHERE device_id = ?").get(phone.deviceId);
      return [{ id: phone.deviceId, paired: phone.pairedAt, fixed: !row,
        minutes: row ? phoneWindow.parse(row["window_minutes"]) : passkeyApprovalWindowMinutes(store) }];
    }),
    projects: repos.map(repo => ({
      repo, added: known.get(repo)?.addedAt ?? null,
      lead: leadPlanApprovalSetting(store, repo, now).enabled, green: releaseApprovalSetting(store, repo).auto,
    })),
  };
  snapshot.parse(current);
  // Only restore entries that still belong to this activation and haven't since been tightened.
  const targets = prior ? current.projects.filter(p => prior.projects.some(old => old.repo === p.repo && old.added === p.added)) : current.projects;
  const phones = prior ? current.phones.filter(p => prior.phones.some(old => old.id === p.id && old.paired === p.paired && old.fixed === p.fixed)) : current.phones;
  const problem = on
    ? last!["actor"] !== by ? "Only the person who turned Fast on can restore these settings."
      : prior!.projects.some(p => !repos.includes(p.repo) && (known.has(p.repo) || p.added === null)) ? "Open Toolroll with access to all the original projects to restore Fast settings." : null
    : mode.owner !== by || mode.mode !== "fast" ? "Lead approval requires a single owner with Fast owner mode on."
      : !repos.length ? "Add a project to use Fast." : null;
  const changed = prior && (mode.mode !== "fast" || current.workspace !== 60 || targets.some(p => !p.green || !p.lead) || phones.some(p => p.minutes !== 60));
  const names = targets.map(p => known.get(p.repo)?.name || p.repo.split("/").pop() || p.repo);
  const digest = createHash("sha256").update(JSON.stringify(["approvals-v1", by, store.accountOf(by)?.generation, last?.["id"], mode.mode, mode.owner, prior, current, names])).digest("hex");
  const restoresLongWindow = prior?.phones.some(old => old.minutes === 480 &&
    phones.some(p => p.id === old.id && p.minutes === 60));
  const view: FastApprovalView = {
    on, digest, projects: names, phones: phones.length, problem,
    restore: prior ? (changed ? "Some settings changed. Turning off keeps those changes." : "Turn off to restore your previous settings.") +
      (restoresLongWindow ? " One or more phones will return to 8 hours." : "") : null,
  };
  return { view, prior, current, targets, phones };
}

export function fastApprovalView(store: Store, context: Context): FastApprovalView | null {
  return state(store, context)?.view ?? null;
}

/** Caller supplies only a live credential ceremony. Check it after re-reading the exact scope, inside the write. */
export function changeFastApprovals(store: Store, context: Context, wanted: boolean, digest: string,
  prove: () => "password-now" | "sso-now" | "passkey" | null): string | null {
  return store.transact(() => {
    const setting = state(store, context);
    if (!setting) return "Only an owner can change Fast.";
    const { view, prior, current, targets, phones } = setting;
    if (view.problem) return view.problem;
    if (view.digest !== digest || wanted === view.on) return "Settings changed. Review Fast again.";
    const proof = prove();
    if (proof !== "password-now" && proof !== "sso-now" && proof !== "passkey") return "Confirm with your password or passkey to change Fast.";
    const { by, now } = context;
    const workspace = prior?.workspace ?? 60;
    if (workspace !== current.workspace && (!prior || current.workspace === 60)) setPasskeyApprovalWindowMinutes(store, workspace);
    for (const phone of phones) {
      if (phone.fixed || (prior && phone.minutes !== 60)) continue;
      const minutes = prior ? prior.phones.find(p => p.id === phone.id)!.minutes : 60;
      if (minutes !== phone.minutes) setPhoneApprovalPolicy(store, { deviceId: phone.id, minutes, by, via: proof === "passkey" ? "phone" : "mac", now });
    }
    for (const p of targets) {
      const old = prior?.projects.find(one => one.repo === p.repo);
      if (prior && !old) throw Error("Missing previous project settings");
      // Restore only choices Fast changed. A later manual switch off must stay off.
      if (wanted ? !p.lead : p.lead && old?.lead === false) setLeadPlanApproval(store, p.repo, wanted, by, now);
      if (wanted ? !p.green : p.green && old?.green === false) setReleaseApproval(store, p.repo, wanted, by, now);
    }
    // As for release evidence, keep the full record. recordAction truncates long details.
    store.handle.prepare("INSERT INTO action_ledger(at,actor,action,outcome,source,detail) VALUES (?,?,?,?,?,?)")
      .run(now.toISOString(), by, ACTION, wanted ? "on" : "off", "policy", JSON.stringify({ ...current, proof, digest }));
    clearPasskeyLeases(store);
    store.bumpWake();
    return null;
  });
}
