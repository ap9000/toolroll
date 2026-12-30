import type { FlowDefinition } from "./flows.js";
import { isRecord } from "./is-record.js";
import type { FlowCardRow, FlowRow, Store } from "./store.js";

export function workflowProgress(store: Store, flow: FlowRow, card: FlowCardRow, definition: FlowDefinition, name: string) {
  if (card.createdBy !== name || !store.accountCanAccess(name, flow.repo)) return undefined;
  const dynamic = "dynamic" in definition && isRecord(definition.dynamic) ? definition.dynamic : null;
  const cap = isRecord(dynamic?.["caps"]) ? dynamic["caps"]["spendMicrousd"] : null;
  const links = store.handle.prepare(`SELECT t.entry,t.task_id,s.stage FROM flow_step_task t
    LEFT JOIN flow_step_run s ON s.card=t.card AND s.entry=t.entry
    WHERE t.card=? ORDER BY t.entry,t.task_id LIMIT 65`).all(card.id);
  const groups = new Map<number, { id: number; stage: string; title: string; tasks: string[]; total?: number }>();
  const paid = store.handle.prepare(`SELECT coalesce(round(r.cost_usd * 1000000),s.microusd) AS amount
    FROM run r LEFT JOIN run_spend s ON s.run=r.id WHERE r.task_ref=? AND r.provider_started_at IS NOT NULL ORDER BY r.id LIMIT 65`);
  let spent: number | null = null, partial = links.length === 65;
  const seen = new Set<string>();
  const add = (id: string, entry: number, stage: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    const ref = store.lookupRef(id);
    if (!ref || ref.repo !== flow.repo) { partial = true; return; }
    const group = groups.get(entry) ?? { id: entry, stage, title: definition.stages.find(s => s.id === stage)?.title ?? stage, tasks: [] as string[] };
    group.tasks.push(id);
    groups.set(entry, group);
    const attempts = paid.all(ref.id);
    if (attempts.length === 65) partial = true;
    for (const run of attempts) {
      if (run["amount"] == null) partial = true;
      else spent = (spent ?? 0) + Number(run["amount"]);
    }
  };
  for (const link of links) add(String(link["task_id"]), Number(link["entry"]), String(link["stage"] ?? card.stage));
  if (card.task) add(card.task, card.entry, card.stage);
  if (card.primaryTask) add(card.primaryTask, card.entry, card.stage);
  if (!groups.size && !dynamic) return undefined;
  const blocks = dynamic?.["steps"];
  for (const group of groups.values()) {
    const block: unknown = Array.isArray(blocks) ? blocks.find((b: unknown) => isRecord(b) && b["id"] === group.stage) : null;
    if (!isRecord(block) || block["kind"] !== "fan-out" || typeof block["from"] !== "string") continue;
    try {
      const list: unknown = JSON.parse(card.outputs["__items." + block["from"]] ?? "null");
      if (Array.isArray(list) && list.length >= group.tasks.length) group.total = list.length;
    } catch { partial = true; }
  }
  const stage = definition.stages.find(s => s.id === card.stage);
  const routes = stage?.options ?? stage?.sort?.answers ?? [];
  return { steps: [...groups.values()], cap: typeof cap === "number" ? cap : null, spent, partial,
    paused: card.waiting?.endsWith("Review the limits to continue.") === true,
    branches: routes.map(option => definition.stages.find(s => s.id === option.to)?.title ?? "End") };
}
