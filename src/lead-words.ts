/**
 * The words a person reads while the lead works, and afterwards (docs: "work row" and "live row" in design/ui-glossary.md).
 * Every lead tool declares them here: the type check fails for a tool without words, so a row can never say only
 * "Working on it". A subject (a task's title, a file's name) is read only from a result the tool already returned: that
 * result passed the caller's access check and redaction, and a refused read has no result, so it can never name anything.
 */
import type { LeadToolName } from "./contracts/lead-tools.js";
import { scanForSecrets } from "./evidence.js";

type Body = Record<string, unknown>;
type Counted = {
  /** "Reading" … */
  doing: string;
  /** … "Read" … */
  did: string;
  /** … "task", "tasks". */
  one: string; many: string;
  /** The thing's own name, from the result. */
  subject?: (body: Body) => unknown;
  /** How many things one call looked at (a list), from the result. */
  count?: (body: Body) => unknown;
  /** The outcome in a few words, from the result. */
  found?: (body: Body) => string | null;
};
/** A step that isn't counted: "Checking the queue", "Checked the queue". */
type Fixed = { doing: string; did: string; one?: undefined; found?: (body: Body) => string | null };
type Words = Counted | Fixed;

const counted = (doing: string, did: string, one: string, many: string, more: Pick<Counted, "subject" | "count" | "found"> = {}): Counted => ({ doing, did, one, many, ...more });
const fixed = (doing: string, did: string, found?: Fixed["found"]): Fixed => ({ doing, did, ...(found ? { found } : {}) });
const list = (key: string) => (body: Body): unknown => Array.isArray(body[key]) ? (body[key] as unknown[]).length : undefined;
const card = counted("Preparing", "Prepared", "card", "cards");

const STATE_WORDS: Record<string, string> = { queued: "not started", running: "running", done: "finished", failed: "stopped", cancelled: "cancelled" };

const WORDS: { [N in LeadToolName]: Words } = {
  get_brief: fixed("Catching up on your work", "Caught up on your work"),
  get_project_activity: fixed("Checking the project's activity", "Checked the project's activity"),
  get_project_context: counted("Reading", "Read", "project", "projects"),
  canvas_list_screens: fixed("Looking at the Canvas screens", "Looked at the Canvas screens"),
  canvas_read_pins: fixed("Reading the Canvas feedback", "Read the Canvas feedback"),
  get_code_map: fixed("Reading the code map", "Read the code map"),
  refresh_code_map: fixed("Asking for a fresh look at main", "Asked for a fresh look at main"),
  get_action_status: counted("Checking", "Checked", "action", "actions"),
  get_actions: fixed("Checking what can be done next", "Checked what can be done next"),
  propose_action: card, propose_task_action: card,
  try_stuck_again: fixed("Trying stuck work again", "Tried stuck work again"),
  get_controls: fixed("Finding the right page", "Found the right page"),
  show_control: fixed("Finding the right page", "Found the right page"),
  show_card: fixed("Putting a card together", "Put a card together"),
  get_findings: counted("Reading", "Read", "review finding", "review findings", { count: list("findings") }),
  offer_approval: counted("Preparing", "Prepared", "approval", "approvals"),
  get_result: counted("Reading", "Read", "result", "results", { subject: body => body["title"] }),
  get_diff: counted("Reading the changes in", "Read the changes in", "result", "results", { subject: body => fileName(body["file"]) }),
  get_check_log: counted("Reading", "Read", "check log", "check logs"),
  get_acceptance_evidence: fixed("Checking the evidence", "Checked the evidence"),
  get_result_images: fixed("Looking at the screenshots", "Looked at the screenshots"),
  propose_review: card,
  recap: fixed("Reading back over the work", "Read back over the work"),
  list_repos: counted("Looking through", "Looked through", "project", "projects", { count: list("repos") }),
  find_tools: fixed("Working out how to do this", "Worked out how to do this"),
  get_project_tools: fixed("Checking the project's tools", "Checked the project's tools"),
  get_flows: fixed("Reading the flows", "Read the flows"),
  propose_flow: card,
  ask_advice: fixed("Preparing a request", "Prepared a request"),
  list_advice: fixed("Checking requests", "Checked requests"),
  read_advice: fixed("Reading a request", "Read a request"),
  give_advice: fixed("Sending a reply", "Sent a reply"),
  get_subagents: fixed("Checking the subagents", "Checked the subagents"),
  propose_subagent: card,
  get_flow_insights: fixed("Checking how the flows are doing", "Checked how the flows are doing"),
  get_skills: fixed("Checking the skills", "Checked the skills"),
  get_project_knowledge: fixed("Reading the project's notes", "Read the project's notes"),
  get_flaky_tests: fixed("Reading the flaky tests list", "Read the flaky tests list"),
  get_task_conversation: counted("Reading", "Read", "task conversation", "task conversations"),
  commit_to: counted("Noting", "Noted", "promise", "promises"),
  release_commitment: counted("Updating", "Updated", "promise", "promises"),
  remember: card,
  manage_standing_directions: fixed("Checking your standing directions", "Checked your standing directions"),
  get_person: counted("Looking up", "Looked up", "person", "people", { subject: body => (body["person"] as Body | undefined)?.["name"] }),
  get_integrations: fixed("Checking what's connected", "Checked what's connected"),
  get_capabilities: fixed("Checking what can run", "Checked what can run"),
  ask_owner: fixed("Preparing a question", "Prepared a question"),
  search_project_memory: fixed("Searching past decisions", "Searched past decisions", body => {
    const hits = Array.isArray(body["hits"]) ? body["hits"].length : null;
    return hits === null ? null : hits === 0 ? "nothing found" : `${hits} found`;
  }),
  get_models: fixed("Checking the models", "Checked the models"),
  list_tasks: counted("Looking through", "Looked through", "task", "tasks", { count: list("tasks") }),
  tidy_preview: fixed("Checking what can be tidied", "Checked what can be tidied"),
  get_task: counted("Reading", "Read", "task", "tasks", { subject: body => body["title"], found: body => STATE_WORDS[String(body["state"])] ?? null }),
  get_agents: fixed("Checking the agents", "Checked the agents"),
  list_decisions: counted("Looking through", "Looked through", "question", "questions", { count: list("decisions") }),
  get_decision: counted("Reading", "Read", "question", "questions"),
  queue: fixed("Checking the queue", "Checked the queue"),
  propose_task: card, propose_start: card, propose_sweep: card, propose_sweep_cancel: card, propose_next: card, propose_reserve: card,
  propose_hold: card, propose_unhold: card, propose_steer: card, propose_dependency_repair: card, propose_scope: card,
  propose_agents: card, propose_answer: card, propose_cancel: card, propose_direct_chat: card, propose_report_followups: card, propose_roadmap_task: card, propose_roadmap_reorder: card, propose_roadmap_batch: card,
  get_sweep: counted("Reading", "Read", "sweep", "sweeps"),
  toolroll_view_read: fixed("Checking how Toolroll looks", "Checked how Toolroll looks"),
  toolroll_view_set: fixed("Changing how Toolroll looks", "Changed how Toolroll looks"),
  list_direct_chats: counted("Looking through", "Looked through", "Direct Chat", "Direct Chats", { count: list("chats") }),
  get_direct_chat: counted("Reading", "Read", "Direct Chat", "Direct Chats", { subject: body => body["title"] }),
  get_direct_chat_diff: fixed("Reading the Direct Chat's changes", "Read the Direct Chat's changes"),
  manage_direct_chat: counted("Updating", "Updated", "Direct Chat", "Direct Chats"),
  get_update_status: fixed("Checking Toolroll’s version", "Checked Toolroll’s version"),
  propose_update: card,
  get_usage_limits: fixed("Checking your usage limits", "Checked your usage limits"),
  get_recent_updates: fixed("Catching up on what changed", "Caught up on what changed"),
  get_attachment: counted("Reading", "Read", "attached file", "attached files"),
  shared_browser: fixed("Looking at the shared browser", "Looked at the shared browser"),
  handoff_task: counted("Handing off", "Handed off", "task", "tasks"),
  orchestrate_workflow: fixed("Setting up the workflow", "Set up the workflow"),
  page_list: fixed("Listing pages", "Listed pages"),
  page_read: fixed("Reading a page", "Read a page"),
  page_create: fixed("Creating a page", "Created a page"),
  page_edit: fixed("Editing a page", "Edited a page"),
  page_write: fixed("Editing a page", "Edited a page"),
  page_link: fixed("Linking pages", "Linked pages"),
  page_attach: fixed("Attaching a page", "Attached a page"),
  roadmap_schema: fixed("Checking the roadmap", "Checked the roadmap"),
  list_roadmap: fixed("Reading the roadmap", "Read the roadmap"),
  roadmap_add: counted("Adding", "Added", "roadmap idea", "roadmap ideas"),
  roadmap_update: counted("Updating", "Updated", "roadmap idea", "roadmap ideas"),
  report_harness_problem: fixed("Reporting a problem", "Reported a problem"),
  // Web
  search_web: counted("Searching the web for", "Searched the web for", "answer", "answers", {
    subject: body => body["question"],
  }),
  read_web_page: counted("Reading", "Read", "web page", "web pages", {
    subject: body => webPageHost(body["finalUrl"] ?? body["url"]),
  }),
  read_github: counted("Reading", "Read", "GitHub page", "GitHub pages", {
    subject: body => githubWorkSubject(body),
  }),
  // Code
  list_files: counted("Listing", "Listed", "file", "files", { count: list("files") }),
  search_code: counted("Searching the code for", "Searched the code for", "pattern", "patterns", {
    subject: body => body["query"],
    found: body => typeof body["total"] === "number" ? (body["total"] === 0 ? "nothing found" : `${body["total"]} found`) : null,
  }),
  read_code: counted("Reading", "Read", "file", "files", {
    subject: body => typeof body["path"] === "string" && !/(^~|^[/\\]|^[a-z]:|(?:^|[/\\])\.\.(?:[/\\]|$))/i.test(body["path"]) ? body["path"] : undefined,
  }),
};

/** A file's own name: a full path is long, and may say more about the machine than the person needs. */
function fileName(path: unknown): unknown {
  return typeof path === "string" ? path.split(/[\\/]/).filter(Boolean).at(-1) : undefined;
}

// Web
function webPageHost(url: unknown): unknown {
  if (typeof url !== "string") return undefined;
  try { return new URL(url).hostname.toLowerCase(); } catch { return undefined; }
}

const GITHUB_WHAT_WORDS: Record<string, string> = {
  commits: "commits",
  releases: "releases",
  pulls: "pull requests",
  issues: "issues",
  readme: "README",
  file: "file",
  search: "search",
};

function githubWorkSubject(body: Body): unknown {
  const repo = body["repo"];
  const what = body["what"];
  if (typeof repo !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return undefined;
  const label = typeof what === "string" ? GITHUB_WHAT_WORDS[what] : undefined;
  return label === undefined ? repo : `${label} in ${repo}`;
}

/** A name from a result as one short line, or null when it is empty, was redacted, or looks like a secret. */
function plainSubject(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (text === "" || /[\p{Cc}\p{Cf}]|\[(?:approver|digest|path|redacted)\]/iu.test(text) || scanForSecrets(text).length > 0) return null;
  return text.length > 80 ? `${text.slice(0, 79).trimEnd()}…` : text;
}

/** What one finished call says about itself. `subject` and `n` are absent when the result didn't give them. `thing`:
 * which one it was, for counting only and never shown, so an unnamed project read twice is still one project. */
export type LeadCallWords = { doing: string; did: string; one?: string; many?: string; n?: number; subject?: string; found?: string; thing?: string };

const UNKNOWN: Words = fixed("Looking into it", "Looked into it");
const wordsFor = (tool: string): Words => Object.hasOwn(WORDS, tool) ? WORDS[tool as LeadToolName] : UNKNOWN;

/** The words before a call has answered; a list says what it lists ("Looking through the tasks"). `subject`: only a name
 * the caller proved itself (the project's label), so two reads of one project are never "2 projects". */
export function callWords(tool: string, subject?: string): LeadCallWords {
  const words = wordsFor(tool), named = words.one === undefined ? null : plainSubject(subject);
  if (words.one !== undefined && words.count !== undefined) return { doing: `${words.doing} the ${words.many}`, did: `${words.did} the ${words.many}` };
  return { doing: words.doing, did: words.did, ...(words.one === undefined ? {} : { one: words.one, many: words.many }), ...(named === null ? {} : { subject: named }) };
}

/** The words once it succeeded, with what its own (checked and redacted) result named. `subject`: a name the caller
 * proved itself (the project's label), used when the result has none. */
export function answeredWords(tool: string, body: unknown, subject?: string): LeadCallWords {
  const base = callWords(tool), words = wordsFor(tool);
  if (typeof body !== "object" || body === null || Array.isArray(body)) return base;
  const record = body as Body;
  if (tool === "search_web" && record["reused"] === true) {
    const query = plainSubject(record["question"]);
    return { doing: "Checking earlier research", did: "Used earlier research", ...(query && { subject: query }) };
  }
  const named = words.one === undefined ? null : plainSubject(words.subject?.(record)) ?? plainSubject(subject);
  const n = words.one === undefined ? undefined : words.count?.(record);
  const found = plainSubject(words.found?.(record));
  const counts = typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  return { ...base, ...(counts && words.one !== undefined ? { doing: words.doing, did: words.did, one: words.one, many: words.many, n } : {}), ...(named === null ? {} : { subject: named }), ...(found === null ? {} : { found }) };
}

const article = (noun: string): string => /^[aeiou]/i.test(noun) && !/^u[sn]i/i.test(noun) ? `an ${noun}` : `a ${noun}`;
const quoted = (name: string): string => `“${name}”`;
const amount = (n: number, one: string, many: string): string => n === 1 ? article(one) : `${n} ${many}`;

/** Several calls as one phrase: "Read 3 tasks, checked the queue" or "Reading “Fix the login page”". */
export function phrase(calls: readonly LeadCallWords[], tense: "doing" | "did"): string {
  const groups: { verb: string; one?: string; many?: string; n: number; names: Set<string>; things: Set<string>; unnamed: boolean }[] = [];
  for (const call of calls) {
    let group = groups.find(one => one.verb === call[tense] && one.one === call.one);
    if (group === undefined) groups.push(group = { verb: call[tense], n: 0, names: new Set(), things: new Set(), unnamed: false, ...(call.one === undefined ? {} : { one: call.one, many: call.many! }) });
    // The same thing read twice is one thing.
    if ((call.subject !== undefined && group.names.has(call.subject)) || (call.thing !== undefined && group.things.has(call.thing))) continue;
    if (call.thing !== undefined) group.things.add(call.thing);
    if (call.subject === undefined) group.unnamed = true; else group.names.add(call.subject);
    group.n += call.n ?? 1;
  }
  const said = groups.slice(0, 3).map(group => group.one === undefined ? group.verb
    : group.n === 0 ? `${tense === "did" ? "Found no" : "Looking for"} ${group.many!}`
    : group.names.size === 1 && !group.unnamed ? `${group.verb} ${quoted([...group.names][0]!)}` : `${group.verb} ${amount(group.n, group.one, group.many!)}`);
  return said.map((one, index) => index === 0 ? one : `${one.charAt(0).toLowerCase()}${one.slice(1)}`).join(", ") + (groups.length > 3 ? " and more" : "");
}

/** A failed call in words: what didn't happen, never what it was about. */
export function failedPhrase(call: LeadCallWords): string {
  const doing = `${call.doing.charAt(0).toLowerCase()}${call.doing.slice(1)}`;
  return `Had trouble ${doing}${call.one === undefined ? "" : ` ${article(call.one)}`}`;
}
