/**
 * The iPhone's quick changes to a workflow. Two roads, and the change itself decides which:
 *
 * - A tap (`changeWorkflow`): flipping an option between values already reviewed, pausing its schedule, or leaving merging
 *   to a person again while nothing runs after the pull request. The phone names the act; the server makes the change from what is saved, so all it can do is take
 *   power away or pick a reviewed line. Nothing the phone sends is stored.
 * - A passkey (`prepareChange`): anything that adds power: a schedule, merging, or no longer merging before steps that then
 *   run on work nobody merged. It is one more kind of selection for the
 *   confirmation every workflow review already takes (workflow-start.ts): the same nonce, digest and single-use tap.
 */
import { z } from "zod";
import { liveBrowserGrant } from "./flow-browser.js";
import { tooLongWith } from "./flow-options.js";
import { describeSchedule, parseSchedule } from "./flow-schedule.js";
import { addFlowTriggerTo, removeFlowTrigger, setFlowTriggerOn } from "./flow-triggers.js";
import { flowReviewDetails, flowReviewLabel, type FlowDefinition } from "./flows.js";
import type { VerifiedApprover } from "./principal.js";
import type { FlowRow, Store } from "./store.js";
import { EditProblem, phoneDrawing, prepareWorkflowEdit, sourceOf, staleWorkflow } from "./workflow-edit.js";
import { intentStamp, isSchedule, needsDecision, plainSchedule, runsUnmerged, scheduled, startsOf, withMerge, workflowIntent } from "./workflow-intent.js";
import { changed, manualStart, onMac, type WorkflowReviewRow } from "./workflow-terms.js";

const target = { project: z.string(), id: z.string().regex(/^[1-9]\d*$/), revision: z.int().positive() };
const value = z.string().min(1).max(40);
const tapSelection = z.discriminatedUnion("act", [
  z.strictObject({ ...target, act: z.literal("option"), option: value, from: value, to: value }),
  z.strictObject({ ...target, act: z.literal("pause"), stamp: z.string() }),
  z.strictObject({ ...target, act: z.literal("wait-to-merge"), stamp: z.string() }),
]);
export const powerSelection = z.strictObject({ ...target, stamp: z.string(), change: z.discriminatedUnion("act", [
  z.strictObject({ act: z.literal("schedule"), schedule: z.string().max(100) }),
  z.strictObject({ act: z.literal("merge") }),
  z.strictObject({ act: z.literal("wait-to-merge") }),
]) });
type Power = z.infer<typeof powerSelection>;

function savedFlow(store: Store, who: VerifiedApprover, { project, id, revision }: { project: string; id: string; revision: number }) {
  const source = sourceOf(store, who, project, id), { flow } = source;
  if (!flow || flow.revision !== revision) throw new EditProblem("revision", staleWorkflow);
  if (store.isDemo()) throw Error("This demo doesn’t save workflows.");
  return { ...source, flow, starts: startsOf(store, flow) };
}
const optionMoved = "Someone else changed this option. Look again, then change it.";
/** The approvals a change to the workflow ends, said with the change. */
const endsApproval = (store: Store, flow: FlowRow, drawing: boolean) =>
  (store.handle.prepare("SELECT 1 FROM flow_unattended_grant WHERE flow=? AND revoked_at IS NULL LIMIT 1").get(flow.id) === undefined ? "" : " Scheduled runs need approving again before they work on their own.")
  + (drawing && liveBrowserGrant(store, flow.id)?.revision === flow.revision ? " Steps that start a browser need approving again on your Mac." : "");
const notMerging = (store: Store, who: VerifiedApprover, flow: FlowRow, definition: FlowDefinition) => {
  const after = runsUnmerged(store, who, flow, definition, false);
  return after === null ? "Pull requests wait for you to merge." : `Pull requests aren’t merged for you. Once checks pass, a request goes on to ${after}.`;
};

/** A signed-in person's tap. One transaction: what was saved is read, checked and changed together. */
export function changeWorkflow(store: Store, who: VerifiedApprover, raw: unknown, now: Date, authorize?: (repo: string, terms?: { definition: FlowDefinition; starts: ReturnType<typeof startsOf> }) => void): { said: string } {
  const change = tapSelection.parse(raw);
  return store.transact(() => {
    const { flow, definition, starts } = savedFlow(store, who, change);
    authorize?.(flow.repo, change.act === "option" ? { definition, starts } : undefined);
    if (change.act === "option") {
      // Only one this phone could show: nobody flips what they can't read.
      if (!workflowIntent(store, who, flow, definition, true).options.some(one => one.id === change.option)) throw new EditProblem("options", optionMoved);
      const full = (to?: string) => tooLongWith(definition, one => one.values.find(each => each.id === (to !== undefined && one.id === change.option ? to : one.value))?.says ?? "");
      if (full(change.to) && !full())
        throw new EditProblem("options", "With this, a step’s instructions would be too long to run. Shorten them first.");
      const flipped = store.flipFlowOption(flow.id, { option: change.option, from: change.from, to: change.to, sawRevision: change.revision, by: who.name }, now);
      if (flipped === false) throw new EditProblem("options", optionMoved);
      return { said: "Saved for the next run." };
    }
    const again = endsApproval(store, flow, change.act === "wait-to-merge");
    const record = (action: string) => store.recordAction({ at: now.toISOString(), actor: who.name, repo: flow.repo, taskId: null, runId: null, source: "request", action, outcome: "recorded", detail: `flow #${flow.id}` });
    if (change.act === "pause") {
      const running = starts.filter(one => isSchedule(one) && one.state === "active");
      // Paused already, by this phone's first try or by someone else: there is nothing left to take away.
      if (running.length === 0) return { said: "The schedule is paused." };
      if (change.stamp !== intentStamp(flow, starts)) throw new EditProblem("revision", staleWorkflow);
      for (const one of running) setFlowTriggerOn(store, store.getFlowTrigger(one.id)!, false, now, who.name);
      record("workflow schedule paused");
      return { said: "The schedule is paused." + again };
    }
    if (change.stamp !== intentStamp(flow, starts)) throw new EditProblem("revision", staleWorkflow);
    const waits = withMerge(definition, false);
    if (JSON.stringify(waits) === JSON.stringify(definition)) return { said: notMerging(store, who, flow, definition) };
    // No reduction then: work nobody merged would go on, so it is reviewed and signed (prepareChange).
    const after = runsUnmerged(store, who, flow, definition, true);
    if (after !== null) throw new EditProblem("merge", `Requests would then go on to ${after} without a merge. Review that first.`);
    if (!store.saveFlow(flow.id, { name: flow.name, definitionJson: JSON.stringify(waits), sawRevision: flow.revision, by: who.name }, now)) throw new EditProblem("revision", staleWorkflow);
    record("workflow merging left to a person");
    return { said: notMerging(store, who, flow, waits) + again };
  });
}

/** What a passkey is asked to confirm. `lines` is the whole workflow as every review shows it, with the change first. */
export function prepareChange(store: Store, who: VerifiedApprover, selected: Power, now: Date, phone: boolean, rows?: WorkflowReviewRow[]) {
  const { change } = selected, source = savedFlow(store, who, selected), { flow, repo, definition, starts } = source;
  if (selected.stamp !== intentStamp(flow, starts)) throw new EditProblem("revision", staleWorkflow);
  if (change.act !== "schedule") {
    const on = change.act === "merge", { start, stages } = withMerge(definition, on), after = on ? null : runsUnmerged(store, who, flow, definition, true);
    if (on && !workflowIntent(store, who, flow, definition, false).approval?.editable) throw new EditProblem("merge", needsDecision);
    if (!on && !definition.stages.some(stage => stage.merge !== undefined)) throw new EditProblem("merge", notMerging(store, who, flow, definition));
    const text = on ? "Pull requests merge once a person approved them and their checks pass."
      : after === null ? "Off. Pull requests wait for you to merge."
      : `Off. As soon as a pull request’s checks pass, its request goes on to ${after} without waiting for a merge. That includes requests already waiting there.`;
    rows?.push({ kind: "fact", label: "Merging", text });
    const edit = prepareWorkflowEdit(store, who, { project: selected.project, id: selected.id, revision: selected.revision, edit: { name: flow.name, owner: flow.owner, start, stages } }, now, phone, rows);
    return { ...edit, operation: change.act, button: on ? "Merge when checks pass" : "Stop merging", lines: [`Merging · ${text}`, ...edit.lines] };
  }
  const when = parseSchedule(change.schedule), schedules = starts.filter(isSchedule), [old] = schedules;
  if (!when) throw new EditProblem("schedule", "Choose a day and a time.");
  if (schedules.length > 1 || old && !plainSchedule(old)) throw Error(onMac);
  if (old?.state === "active" && old.config.schedule === change.schedule) throw new EditProblem("schedule", "It already runs at that time.");
  const drawing = phoneDrawing(store, who, source, phone, rows, old?.id ?? 0);
  // What each run is called and told stays as it was signed. Only the clock changes.
  const { title, description, zone } = old?.config.kind === "schedule" ? old.config : { title: flow.name, description: null, zone: null };
  const before = old && parseSchedule(old.config.schedule), clockOf = (one: typeof when) => one.kind === "every" ? "" : one.timezone ?? "UTC";
  // The time zone it had, where that changes too.
  const zoned = before && clockOf(before) !== clockOf(when) ? ` (${describeSchedule(before)})` : "";
  const was = !old ? manualStart : (old.state === "paused" ? "Paused · " : "") + scheduled(old.config.schedule) + zoned;
  const startsIn = zone === null ? null : definition.stages.find(step => step.id === zone);
  if (startsIn === undefined) throw Error(changed);
  // All that is saved or turned on, first, above the workflow as it is.
  const facts: [string, string][] = [["Runs", `${was} → ${scheduled(change.schedule)} (${describeSchedule(when)})`],
    ...(old?.state === "paused" ? [["Paused schedule", "Turned back on"] as [string, string]] : []),
    ["Each scheduled run is called", flowReviewLabel(title)],
    ...(description === null ? [] : [["Each scheduled run is told", flowReviewDetails(description)] as [string, string]]),
    ...(startsIn === null ? [] : [["Each scheduled run starts in", flowReviewLabel(startsIn.title)] as [string, string]])];
  rows?.unshift(...facts.map(([label, text]) => ({ kind: "fact" as const, label, text })));
  return { repo, revision: flow.revision, title: flow.name, operation: "schedule", button: "Set schedule", lines: [...facts.map(fact => fact.join(" · ")), ...drawing.lines],
    exact: { schedule: change.schedule, before: old ?? null, title, description, zone, steps: drawing.exact },
    run: () => {
      const saved = old && store.getFlowTrigger(old.id)!;
      if (saved && old.config.schedule === change.schedule) setFlowTriggerOn(store, saved, true, now, who.name);
      else {
        if (saved) removeFlowTrigger(store, saved, now, null, who.name);
        const added = addFlowTriggerTo(store, flow, { kind: "schedule", schedule: change.schedule, title, ...(description === null ? {} : { description }), ...(zone === null ? {} : { zone }) }, who.name, now, null);
        if (!added.ok) throw Error(added.message);
      }
      return { said: "Schedule saved.", href: "/flows/" + flow.id, revision: store.getFlow(flow.id)!.revision };
    } };
}
