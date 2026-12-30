import type { Store } from "../store.js";
import type { VerifiedApprover } from "../principal.js";
import { hasDisguisedText, hasForbiddenControls } from "../decision.js";
import { carriesKey } from "../secret-shapes.js";
import { Crew, defaultCrewSize } from "./board.js";
import { setupEvidence } from "../contracts/task-setup.js";

const labels = {
  "shared-files":"Shared files", dependencies:"Related changes", "unclear-scope":"Unclear scope", "fan-out":"Several items",
};
const plans = {
  presetIsolated:"Preset, separate", presetCrew:"Preset, crew chat",
  dynamicIsolated:"Drafted, separate", dynamicCrew:"Drafted, crew chat",
};

export function explainSetup(input: Record<string,unknown>, crew: boolean) {
  const { reason, signals = [], estimates } = setupEvidence.parse(input);
  if (reason && (hasDisguisedText(reason) || hasForbiddenControls(reason) || carriesKey(reason)))
    throw Error("Remove hidden characters or private information from the reason.");
  const related = signals.includes("shared-files") || signals.includes("dependencies");
  const choice = crew ? "presetCrew" : "presetIsolated";
  const options = (Object.keys(plans) as (keyof typeof plans)[]).map(key => ({
    key, name:plans[key], microusd:estimates?.[key] ?? null,
  }));
  const line = reason ?? (crew ? "The agents can share findings." : "The agents work separately.");
  const money = (value:number|null) => value === null ? "unknown" : "$"+(value/1_000_000).toFixed(6).replace(/0{1,4}$/,"");
  const selected = options.find(o=>o.key===choice)!;
  const alternatives = options.filter(o=>o.key!==choice);
  const cost = "Estimated cost "+money(selected.microusd);
  return { related, cost, snapshot:{planning:"preset",communication:crew ? "crew" : "isolated",reason:line,signals,
    estimateMicrousd:selected.microusd,alternatives}, lines:[
    line,
    ...(signals.length ? [signals.map(s=>labels[s]).join(" · ")] : []),
    cost,
    ...alternatives.map(o=>o.name+" · "+money(o.microusd)),
  ] };
}

export function crewJob(store: Store, who: VerifiedApprover, input: Record<string,unknown>, turn?: number) {
  const crew = new Crew(store), db = crew.db;
  const unavailable = () => { throw Error("Choose a job in this conversation with two to five agents."); };
  if ((input.sweep === undefined) === (input.board === undefined)) return unavailable();
  const sweep = input.sweep === undefined ? null : store.getSweep(Number(input.sweep));
  if (input.sweep !== undefined && (!sweep?.thread || sweep.owner !== who.name)) return unavailable();
  const found = sweep ? db.prepare("SELECT id FROM crew_board WHERE lead_thread_id=? AND job=?").get(sweep.thread,"sweep:"+sweep.id)?.id : input.board;
  const b = found ? crew.access(Number(found),{kind:"person",name:who.name}) : null;
  if ((found && !b) || b?.enabled) return unavailable();
  const thread = Number(sweep?.thread ?? b?.lead_thread_id), repo = String(sweep?.repo ?? b?.repo);
  const t = store.getLeadThread(thread);
  if (!t || t.closedAt || t.approver !== who.name || !who.repos.includes(repo) || !store.accountCanAccess(who.name,repo)
    || (turn !== undefined && store.getLeadTurn(turn)?.thread !== thread)) return unavailable();
  const team = db.prepare("SELECT projects_json FROM team_conversation WHERE thread=?").get(thread);
  if (team ? !store.canUseTeamMateThread(who.name,who.generation,thread) || !JSON.parse(String(team.projects_json)).includes(repo)
    : !who.acceptsHistory(t.ceilingDigest)) return unavailable();
  const tasks = sweep ? db.prepare("SELECT root_task FROM lead_sweep_task WHERE sweep=? ORDER BY ordinal LIMIT ?")
    .all(sweep.id,defaultCrewSize+1).map(r=>String(r.root_task)) : crew.members(Number(found)).map(m=>String(m.lane_id));
  if (tasks.length < 2 || tasks.length > defaultCrewSize || tasks.some(id=>store.lookupRef(id)?.repo!==repo)) return unavailable();
  // The Lead may have chosen some of the job's agents. Any other member means the job changed.
  if (sweep && b && crew.members(Number(found)).some(m=>!tasks.includes(String(m.lane_id)))) return unavailable();
  return {thread,repo,job:sweep ? "sweep:"+sweep.id : String(b!.job),tasks,title:sweep?.title ?? String(b!.title),
    revision:Number(b?.setup_revision ?? 0),board:found ? Number(found) : null};
}
