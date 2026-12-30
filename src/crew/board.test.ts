import { crewThread, wideReads } from "../../test/crew.js";
import { expect, test, vi } from "vitest";
import { CrewPostInputSchema, type CrewAuthor } from "../contracts/crew.js";
import { leadChatSchema } from "../contracts/engine-api.js";
import { addApprover } from "../scope.js";
import { openStore } from "../store.js";
import { TeamLeads } from "../team-leads.js";
import { conversation } from "./conversation.js";
import { Crew } from "./board.js";
import { carriesKey, holdsKeyShape } from "../secret-shapes.js";
import { explainSetup } from "./proposal.js";
import { reportTurn, spend } from "./spend.js";
import { waitForPost } from "./wait.js";

const start = new Date("2026-12-29T08:00:00.000Z");
const person = { kind: "person", name: "alex" } as const;
const lane = (lane: string): CrewAuthor => ({ kind: "lane", lane });

function setup() {
  const store = openStore(":memory:"), crew = new Crew(store), db = crew.db;
  const auth = addApprover(store, "alex", start);
  if (!auth.ok) throw Error("Missing fixture account");
  const thread = crewThread(store, ["/one","/two"], start);
  let now = start;
  const clock = () => now;
  const advance = (ms: number) => { now = new Date(now.getTime() + ms); };
  const lease = (id: string, generation: number) => db.prepare(`INSERT INTO claim(lease_id,task_ref,lease_generation,runner,acquired_at,heartbeat_at,expires_at)
    VALUES(?,?,?,'local',?,?,?)`).run(id + generation,store.lookupRef(id)!.id,generation,now.toISOString(),now.toISOString(),new Date(now.getTime() + 3_600_000).toISOString());
  const job = (card: number, repo: string, ...tasks: string[]) => {
    for (const id of tasks) {
      store.createTask({ id, title: id }, now);
      store.placeTask(store.lookupRef(id)!.id, repo, {}, now);
      lease(id,1);
    }
    return crew.register({ thread, owner: "alex", repo, tasks, card }, now);
  };
  const board = job(12,"/one","a","b","c"), other = job(13,"/two","d");
  expect(crew.boardOf({ card: 12 })).toBeNull();
  db.exec("UPDATE crew_board SET enabled=1");
  const post = (from: CrewAuthor, key: string, input: object = {}) =>
    crew.post(board,from,CrewPostInputSchema.parse({ kind: "finding", body: "Search", ...input }),key,clock());
  return { store, db, crew, board, other, post, clock, advance, lease, auth };
}

test("a read cursor ahead of the wake sequence waits through unrelated posts and stops promptly", async () => {
  const {store,board,post,clock,advance} = setup();
  vi.useFakeTimers({toFake:["setTimeout","clearTimeout"]});
  try {
    post(lane("a"),"one");
    let active=true, done=false;
    const wait = (cursor:number) => waitForPost(store,board,"a",cursor,clock,20000,undefined,()=>active);
    const result=wait(1).then(value=>{done=true;return value;});
    post(lane("b"),"two",{kind:"status"});
    advance(100);
    await vi.advanceTimersByTimeAsync(100);
    expect.soft(done).toBe(false);
    post(lane("b"),"three",{toLane:"a"});
    expect(await result).toBe(true);
    let stopped=false;
    const stop=wait(3).then(value=>{stopped=!value;});
    active=false;
    advance(100);
    await vi.advanceTimersByTimeAsync(100);
    expect(stopped).toBe(true);
    await stop;
    active=true;
    const race=waitForPost(store,board,"a",3,()=>{ if(active){active=false;post(lane("b"),"four",{toLane:"a"});} return clock(); },20000);
    await vi.advanceTimersByTimeAsync(100);
    expect(await race).toBe(true);
  } finally { vi.useRealTimers(); store.close(); }
});

test("late members page earlier public messages and replies without seeing private history", () => {
  const {store,db,board,crew,post,clock}=setup();
  try {
    const root=post(lane("a"),"file",{kind:"claim",files:["src/search.ts"]});
    if(!root.ok) throw Error(root.reason);
    post(lane("a"),"private",{toLane:"b"});
    post(person,"decision",{kind:"decision",replyTo:root.post.id});
    const thread=Number(db.prepare("SELECT lead_thread_id FROM crew_board WHERE id=?").get(board)?.lead_thread_id);
    store.createTask({id:"late",title:"Search"},clock());
    store.placeTask(store.lookupRef("late")!.id,"/one",{},clock());
    crew.register({thread,owner:"alex",repo:"/one",tasks:["late"],card:12},clock());
    post(lane("b"),"new",{toLane:"late"});
    const first=crew.read(board,lane("late"),0,1);
    expect(first.posts.map(p=>p.seq)).toEqual([1]);
    expect(crew.read(board,lane("late"),first.next,20).posts.map(p=>p.seq)).toEqual([3,4]);
    expect(crew.read(board,lane("late"),0,20,{thread:root.post.id,kinds:["decision"]}).posts.map(p=>p.seq)).toEqual([3]);
  } finally {store.close();}
});

test("direct replies keep their audience, address only the recipient and never escape a rolled back write", async () => {
  const { store, db, crew, board, other, post, clock } = setup();
  try {
    expect(crew.boardOf({ card: 12 })).toBe(board);
    expect(crew.boardOf({ lane: "d" })).toBe(other);
    expect(post(lane("d"),"forged")).toMatchObject({ reason: "not-member" });
    const waiting = waitForPost(store,board,"b",0,clock,5000);
    expect(() => store.transact(() => { post(lane("a"),"lost",{ toLane:"b" }); throw Error("rollback"); })).toThrow("rollback");
    expect(post(lane("a"),"s",{ kind: "status", body: "@b" }).ok).toBe(true);
    post(lane("a"),"n",{ body: "Nothing to add", toLane:"b" });
    expect(db.prepare("SELECT 1 FROM crew_wake WHERE reason IS NOT NULL").get()).toBeUndefined();
    const dm = post(lane("a"),"dm",{ body: "@c", toLane: "b" });
    if (!dm.ok) throw Error(dm.reason);
    expect(await waiting).toBe(true);
    expect(await waitForPost(store,board,"b",2,clock,5000)).toBe(true);
    expect(db.prepare("SELECT lane_id FROM crew_wake WHERE reason IS NOT NULL").all()).toEqual([{ lane_id: "b" }]);
    expect(post(lane("c"),"read",{ replyTo:dm.post.id })).toMatchObject({ reason:"unknown-post" });
    expect(post(lane("b"),"leak",{ replyTo:dm.post.id,toLane:"c" })).toMatchObject({ reason:"invalid" });
    expect(post(lane("b"),"reply",{ replyTo:dm.post.id })).toMatchObject({ post: { threadRoot:dm.post.id,toLane:"a" } });
    expect(crew.read(board,lane("c"),1,50).posts).toEqual([]);
    expect(crew.read(board,{ kind:"workflow", card:12, step:"test" },1,50).posts).toEqual([]);
    expect(crew.read(board,person,1,50).posts).toHaveLength(3);
    expect(crew.read(other,lane("a"),0,50).posts).toEqual([]);
    db.prepare("UPDATE task_ref SET repo=? WHERE id=?").run("/two",store.lookupRef("b")!.id);
    expect(crew.read(board,person,0,50).posts).toEqual([]);
    expect(crew.boardOf({ lane:"b" })).toBeNull();
  } finally { store.close(); }
});

test("a person's reply in a thread between two agents reaches both of them and nobody else", () => {
  const { store, db, crew, board, post } = setup();
  try {
    const dm = post(lane("a"),"dm",{ toLane:"b" });
    if (!dm.ok) throw Error(dm.reason);
    const woken = (seq: number) => db.prepare("SELECT lane_id,reason FROM crew_wake WHERE post_seq=? ORDER BY lane_id").all(seq).map(r => ({ ...r }));
    const both = [{ lane_id:"a", reason:"direct" },{ lane_id:"b", reason:"direct" }];
    expect(post(person,"reply",{ replyTo:dm.post.id })).toMatchObject({ post:{ toLane:"b" } });
    expect(woken(2)).toEqual(both);
    expect(crew.read(board,lane("a"),1,20).posts.map(p => p.seq)).toEqual([2]);
    expect(post(person,"named",{ replyTo:dm.post.id,toLane:"a" })).toMatchObject({ post:{ toLane:"a" } });
    expect(woken(3)).toEqual(both);
    expect(post(person,"outside",{ replyTo:dm.post.id,toLane:"c" })).toMatchObject({ reason:"invalid" });
    expect(crew.read(board,lane("c"),0,20).posts).toEqual([]);
    const own = post(person,"own",{ toLane:"b" });
    if (!own.ok) throw Error(own.reason);
    post(person,"more",{ replyTo:own.post.id });
    expect(woken(5)).toEqual([{ lane_id:"b", reason:"direct" }]);
  } finally { store.close(); }
});

test("a person's message to everyone reaches every agent once, whatever they subscribed to, and an agent's reaches nobody", () => {
  const { store, db, post } = setup();
  try {
    db.exec("UPDATE crew_member SET subscriptions='[]' WHERE lane_id='c'");
    const woken = (sent: ReturnType<typeof post>) => {
      if (!sent.ok) throw Error(sent.reason);
      return db.prepare("SELECT lane_id FROM crew_wake WHERE post_seq=? AND reason IS NOT NULL ORDER BY lane_id").all(sent.post.seq).map(r => r["lane_id"]);
    };
    const all = ["a","b","c"], asked = post(person,"ask",{ kind:"question", body:"Is search done?" });
    expect.soft(woken(asked)).toEqual(all);
    expect.soft(post(person,"ask",{ kind:"question", body:"Is search done?" })).toEqual(asked);
    expect.soft(db.prepare("SELECT count(*) AS n FROM crew_wake WHERE reason IS NOT NULL").get()!["n"]).toBe(3);
    expect.soft(woken(post(person,"more",{ kind:"question", body:"And the filters?", replyTo:asked.ok ? asked.post.id : 0 }))).toEqual(all);
    expect.soft(woken(post(person,"named",{ kind:"question", body:"@b is search done?" }))).toEqual(["b"]);
    expect.soft(woken(post(person,"done",{ kind:"status" }))).toEqual([]);
    expect.soft(woken(post(lane("a"),"plain"))).toEqual([]);
    expect.soft(woken(post(lane("a"),"asks",{ kind:"question", body:"Does anyone know?" }))).toEqual([]);
    const dm = post(lane("a"),"dm",{ toLane:"b" });
    if (!dm.ok) throw Error(dm.reason);
    expect.soft(woken(post(person,"private",{ kind:"question", replyTo:dm.post.id }))).toEqual(["a","b"]);
  } finally { store.close(); }
});

test("retries, lease replacement, expiry and rate limits use saved identities and the caller's clock", () => {
  const { store, db, crew, board, post, clock, advance, lease } = setup();
  try {
    for (const body of ["hidden\u202eorder", "ghp_" + "a".repeat(36)]) expect(post(lane("a"),"secret",{ body })).toMatchObject({ reason:"secret" });
    expect(post(lane("a"),"order",{ kind:"decision" })).toMatchObject({ reason:"invalid" });
    const path = { kind:"claim", files:["src/main.ts"] }, folder = { kind:"intent", files:["src/"] };
    expect(post(lane("a"),"x",path)).toMatchObject({ post:{seq:1} });
    expect(post(lane("a"),"x",path)).toMatchObject({ post:{seq:1} });
    expect(post(lane("a"),"x",folder)).toMatchObject({ reason:"invalid" });
    expect(post(lane("b"),"folder",folder)).toMatchObject({ post:{overlaps:[{lane:"a"}]} });
    lease("a",2);
    expect(post(lane("b"),"again",folder)).toMatchObject({ post:{overlaps:[]} });
    post(lane("a"),"y",path);
    for (let i=0;i<4;i++) expect(post(lane("a"),String(i)).ok).toBe(true);
    expect(post(lane("a"),"more")).toMatchObject({ reason:"rate-limited" });
    advance(60_000);
    expect(post(lane("a"),"more").ok).toBe(true);
    advance(840_000);
    expect(post(lane("b"),"expired",folder)).toMatchObject({ post:{overlaps:[]} });
    reportTurn(crew,board,"a","job","task",60);
    reportTurn(crew,board,"b","chat","chatter",41,70);
    reportTurn(crew,board,"b","chat","chatter",41,70);
    expect(spend(crew,board)).toEqual({ totalMicrousd:101, chatterMicrousd:41, taskMicrousd:60, contextPercent:70 });
    reportTurn(crew,board,"b","unknown","chatter",null);
    expect(spend(crew,board)).toEqual({totalMicrousd:null,taskMicrousd:60,chatterMicrousd:null,contextPercent:null});
    expect(post(lane("a"),"update").ok).toBe(true);
    expect(crew.read(board,lane("a"),0,2).posts).toHaveLength(2);
    for (const [sql, index] of [["SELECT seq FROM crew_post WHERE board_id=1 AND kind='intent' AND seq>1 ORDER BY seq LIMIT 5","crew_kind"],
      ["SELECT path FROM crew_claim WHERE board_id=1 AND path>='a/' AND path<'a0' AND released_at IS NULL LIMIT 50","crew_active"]] as const)
      expect(db.prepare("EXPLAIN QUERY PLAN " + sql).all().map(r => r.detail).join()).toContain(index);
  } finally { store.close(); }
});

/** Key shapes, joined at run time so no key-shaped text is in the source. */
const keys = [["so", "0123456789ab", "aB3_".repeat(11).slice(0, 43)], ["sor", "0123456789ab", "aB3-".repeat(11).slice(0, 43)], ["lt", "0123456789ab", "x9Yz".repeat(11).slice(0, 43)],
  ["ghp", "aB3d".repeat(9)], ["lin", "api", "aB3d".repeat(8)], ["lin", "wh", "aB3d".repeat(8)]].map(parts => parts.join("_"))
  .concat(["xapp", "1", "A0B1C2D3E4", "abcdef012345"].join("-"), "Bearer " + "aB3d".repeat(9));

test("a key in any shape, split by unseen characters or behind escapes, is refused without being repeated", () => {
  const { store, db, post } = setup();
  try {
    const escaped = (text: string) => String.raw`\u` + text.charCodeAt(0).toString(16).padStart(4, "0") + text.slice(1);
    const kept = db.prepare("SELECT count(*) AS n FROM crew_post").get()!["n"];
    let n = 0;
    for (const key of keys) for (const text of [key, key.slice(0, 9) + "\u200b" + key.slice(9), key.slice(0, 9) + "\u200d\ufeff" + key.slice(9),
      key.slice(0, 9) + "\u{e0041}" + key.slice(9), escaped(key), escaped(escaped(key))])
      for (const from of [lane("a"), person]) {
        const sent = post(from, "key-" + n++, { body: "Use " + text });
        expect.soft(sent, JSON.stringify(text)).toEqual({ ok: false, reason: "secret", message: "Remove passwords, keys or hidden characters and try again." });
      }
    expect(db.prepare("SELECT count(*) AS n FROM crew_post").get()!["n"]).toBe(kept);
    for (const body of ["Done \u{1f468}\u200d\u{1f469}\u200d\u{1f467} \u2764\ufe0f", "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645", "\u0915\u094d\u200d\u0937", String.raw`Match \bfoo\s+ in C:\src\app`])
      expect.soft(post(person, "plain-" + n++, { body }), body).toMatchObject({ ok: true, post: { body } });
    for (const key of keys) expect.soft(() => explainSetup({ reason: "Use " + key.slice(0, 9) + "\u200b" + key.slice(9) }, true), key).toThrow("Remove hidden characters or private information from the reason.");
  } finally { store.close(); }
});

test("text behind more escapes than are read is refused, ordinary backslashes are not, and a longer message takes no more than its share of reading", () => {
  const { store, post } = setup();
  try {
    const buried = "\\".repeat(512) + "u0067" + keys[3]!.slice(1);
    expect(carriesKey(buried)).toBe(true);
    expect(holdsKeyShape(buried)).toBe(true);
    expect(post(person, "deep", { body: buried })).toMatchObject({ ok: false, reason: "secret" });
    const nested = JSON.stringify(JSON.stringify({ path: String.raw`C:\src\app`, pattern: String.raw`^\\server\\share\d+$` }));
    for (const body of [String.raw`C:\Users\someone\new\test\u12\x`, String.raw`\\\\server\\share`, String.raw`/^(?:\\[\\"]|\w)+\.ts$/`, nested])
      expect.soft(post(person, "plain-" + body.length, { body }), body).toMatchObject({ ok: true, post: { body } });
    // Counted, not timed: ten times the text takes about ten times the matches, whatever it repeats.
    const matches = (body: string) => { const exec = vi.spyOn(RegExp.prototype, "exec"); try { carriesKey(body); return exec.mock.calls.length; } finally { exec.mockRestore(); } };
    for (const unit of ["\\", "\\\\u005c", "%25", "&#38;", "a.", "https://a:", "\u200b"]) {
      const short = matches(unit.repeat(200).slice(0, 200)), long = matches(unit.repeat(2_000).slice(0, 2_000));
      expect(short, unit).toBeGreaterThan(0);
      expect(long / short, unit).toBeLessThanOrEqual(12);
    }
  } finally { store.close(); }
});

test("a Lead keeps interleaved jobs in commit order and pages without mixing accounts", () => {
  const {store,crew,board,other,clock,advance}=setup();
  try {
    const lead="lead:"+crew.access(board,person)!.lead_thread_id;
    for (let i=1;i<=22;i++) {
      const sent=crew.post(i===2 ? other : board,person,CrewPostInputSchema.parse({kind:"finding",body:"Update "+i}),String(i),clock());
      expect(sent.ok).toBe(true);
    }
    const page=(name:string,after:number,repo?:string)=>conversation(store,lead,name,{crewCursor:after},clock(),r=>!repo||r===repo,()=>true)!;
    const first=page("alex",0);
    expect(first.groups.map(g=>g.board)).toEqual([board,other,board]);
    expect(first.meters.map(m=>m.board)).toEqual([other,board]);
    expect(first.more).toBe(true);
    expect(crew.read(board,lane("a"),0,50).posts).toHaveLength(20);
    const after = crew.read(board,person,0,50).next;
    for (let i=0;i<4;i++) expect(crew.post(board,person,CrewPostInputSchema.parse({kind:"finding",body:"x ".repeat(999)+"xx"}),"long-"+i,clock()).ok).toBe(true);
    const batch=crew.read(board,lane("a"),after,50);
    expect(batch.posts).toHaveLength(3);
    expect(crew.read(board,lane("a"),batch.next,50).posts).toHaveLength(1);
    advance(60_000);
    expect(page("alex",first.next)).toMatchObject({groups:[{posts:[{id:21},{id:22},{id:23},{id:24},{id:25},{id:26}]}],more:false});
    expect(page("alex",0,"/one").groups.map(g=>g.board)).toEqual([board]);
    expect(page("bea",0)).toMatchObject({groups:[],meters:[],running:[],next:0,more:false,nextJob:null});
    const older=(crewBefore?:number)=>conversation(store,lead,"alex",{...(crewBefore && {crewBefore})},clock(),()=>true,()=>true)!;
    const ids=(p:ReturnType<typeof older>)=>p.groups.flatMap(g=>g.posts.map(x=>x.id));
    const newest=older();
    expect(newest).toMatchObject({next:26,more:false,before:7});
    // The apps are built from the contract, and the terminal client refuses a field it does not list.
    expect(leadChatSchema.shape.crew.unwrap().strict().safeParse(newest).error).toBeUndefined();
    expect(ids(newest)).toEqual(Array.from({length:20},(_,i)=>i+7));
    expect(ids(older(7))).toEqual([1,2,3,4,5,6]);
    expect(older(7).before).toBeUndefined();
    const add=crew.db.prepare(`INSERT INTO crew_post SELECT ${crew.db.prepare("SELECT name FROM pragma_table_info('crew_post')").all()
      .map(r=>({id:"NULL",seq:"seq+?",retry:"'r'||?",thread_root_id:"1"} as Record<string,string>)[String(r.name)] ?? String(r.name)).join()} FROM crew_post WHERE id=26`);
    for (let i=1;i<=200;i++) add.run(i,i);
    const busy=older();
    expect(busy).toMatchObject({next:226,groups:[],before:27});
    expect(ids(older(27))).toEqual(ids(newest));
    for (const kind of ["question", "failure"]) {
      crew.db.prepare("UPDATE crew_post SET kind=?,author=? WHERE id=225").run(kind, JSON.stringify(lane("a")));
      for (const [who, update, root, open] of [
        [lane("a"), "status", 1, true], [lane("a"), "control", 1, true], [lane("b"), "finding", 1, true],
        [lane("a"), "finding", 1, false], [lane("a"), "finding", null, false], [person, "decision", 1, false],
      ] as const) {
        crew.db.prepare("UPDATE crew_post SET kind=?,author=?,thread_root_id=? WHERE id=226").run(update, JSON.stringify(who), root);
        expect(ids(older()).includes(225)).toBe(open);
        if (open) expect(older().groups).toMatchObject([{ board, posts: [{ id: 225, kind, threadRoot: 1 }] }]);
      }
    }
    expect(crew.db.prepare("EXPLAIN QUERY PLAN SELECT * FROM crew_post WHERE lead_key=? AND id<? ORDER BY id DESC LIMIT 200").all(lead,9)
      .map(r=>r.detail).join()).toContain("crew_feed");
    expect(crew.db.prepare("EXPLAIN QUERY PLAN SELECT * FROM crew_post WHERE lead_key=? AND id>? ORDER BY id LIMIT 21").all(lead,0)
      .map(r=>r.detail).join()).toContain("crew_feed");
  } finally {store.close();}
});

test("the Lead feed reports whether a request still needs an answer across pages", () => {
  const { store, crew, board, db, clock, post } = setup();
  try {
    const lead = "lead:" + crew.access(board, person)!.lead_thread_id;
    const read = (page = {}) => conversation(store, lead, person.name, page, clock(), () => true, () => true)!;
    const posts = (page = {}) => read(page).groups.flatMap(group => group.posts);
    const first = post(lane("a"), "rows", { kind: "question" });
    if (!first.ok) throw Error(first.reason);
    const root = first.post.id;
    const peer = { kind: "workflow", card: 12, step: "layout" } as const;
    for (let i = 1; i <= 30; i++) expect(post(peer, String(i), { replyTo: root }).ok).toBe(true);
    const answer = db.prepare("UPDATE crew_post SET author=?, kind=?, claim_state=? WHERE id=?");
    const schema = leadChatSchema.shape.crew.unwrap();
    for (const kind of ["question", "failure"]) {
      db.prepare("UPDATE crew_post SET kind=? WHERE id=?").run(kind, root);
      for (const [who, update, copy, settled] of [
        [person, "decision", null, true], [{ kind: "lead" }, "finding", null, true],
        [lane("a"), "finding", null, true], [lane("b"), "finding", null, false],
        [lane("a"), "control", null, false], [lane("a"), "status", null, false],
        [person, "question", '{"leadMessage":1}', false], [{ kind: "lead" }, "question", '{"leadCard":1}', false],
      ] as const) {
        answer.run(JSON.stringify(who), update, copy, root + 25);
        const opening = schema.parse(read());
        expect(opening.groups[0]?.posts).toMatchObject([{ id: root, replies: 30, settled }]);
        expect(posts({ crewCursor: 0 })[0]).toMatchObject({ id: root, settled });
        expect(crew.details(first.post, clock())).toMatchObject({ settled });
        if (copy) expect(posts({ crewCursor: root + 24 }).map(p => p.id)).not.toContain(root + 25);
      }
    }
    expect(wideReads(store, /crew_post/, () => read())).toEqual([]);
    expect(post(person, "elsewhere", { kind: "question" }).ok).toBe(true);
    expect(posts()[0]).toMatchObject({ settled: false });
    expect(posts()[1]).not.toHaveProperty("settled");
    expect(post(lane("a"), "private", { kind: "question", toLane: "b" }).ok).toBe(true);
    expect(posts()[0]).toMatchObject({ settled: true });
    expect(posts().at(-1)).not.toHaveProperty("settled");
  } finally { store.close(); }
});

test("running jobs come first, then the newest, and paging reaches every one", () => {
  const { store, db, crew, board, other, clock } = setup();
  try {
    const { lead_thread_id: thread } = crew.access(board, person)!;
    const boards = [board, other];
    for (let n = 0; n < 5; n++) {
      store.createTask({ id: "job-" + n, title: "job" }, clock());
      store.placeTask(store.lookupRef("job-" + n)!.id, "/one", {}, clock());
      const made = crew.register({ thread: Number(thread), owner: "alex", repo: "/one", card: 20 + n, tasks: ["job-" + n] }, clock());
      crew.configure(made, true, clock());
      boards.push(made);
    }
    // Only the second job still has an agent at work, and six newer or older ones don't.
    db.exec("UPDATE claim SET released_at=acquired_at WHERE lease_id<>'d1'");
    const order: number[] = [];
    let cursor: number | null = 0, pages = 0;
    while (cursor !== null && pages++ < 9) {
      const page: NonNullable<ReturnType<typeof conversation>> = conversation(store, "lead:" + thread, "alex", { jobCursor: cursor }, clock(), () => true, () => true)!;
      expect(page.meters.length).toBeLessThanOrEqual(2);
      order.push(...page.meters.map(m => m.board));
      // The apps ask for another page only while the cursor grows.
      if (page.nextJob !== null) expect(page.nextJob).toBeGreaterThan(cursor);
      cursor = page.nextJob;
    }
    expect(order).toEqual([other, boards[6], boards[5], boards[4], boards[3], boards[2], board]);
  } finally { store.close(); }
});

test("a message to one agent from the Lead or a workflow is refused, and so is a reply to an old one", () => {
  const { store, db, post } = setup();
  try {
    const lead: CrewAuthor = { kind: "lead" }, workflow: CrewAuthor = { kind: "workflow", card: 12, step: "fix" };
    for (const from of [lead, workflow]) expect.soft(post(from, "one", { toLane: "a" })).toEqual({ ok: false, reason: "invalid", message: "Send this to the whole crew. A private reply can’t reach you." });
    expect(post(workflow, "all")).toMatchObject({ ok: true });
    const old = post(person, "old", { toLane: "a" });
    if (!old.ok) throw Error("post");
    db.prepare("UPDATE crew_post SET author=? WHERE id=?").run(JSON.stringify(workflow), old.post.id);
    expect(post(lane("a"), "answer", { replyTo: old.post.id })).toEqual({ ok: false, reason: "invalid", message: "A private reply can’t reach the sender. Send it to the whole crew." });
    expect(post(person, "note", { toLane: "a" })).toMatchObject({ ok: true });
  } finally { store.close(); }
});

test("pin changes preserve order, reject stale reorders, enforce 20 and forget closed conversations", () => {
  const {store,crew,board,clock,auth}=setup();
  try {
    const actor={name:"alex",generation:store.accountOf("alex")!.generation};
    const team=new TeamLeads(store,()=>["/one","/two"]);
    const thread=Number(crew.access(board,person)!.lead_thread_id), personal="lead:"+thread;
    const pin=(leadId:string,requestId:string,pinned=true)=>team.execute(actor,{operation:"pin",args:{leadId,requestId,pinned}},clock());
    expect(pin(personal,"one").ok).toBe(true);
    expect(pin(personal,"one")).toMatchObject({result:{replayed:true}});
    expect(pin(personal,"one",false)).toMatchObject({code:"request-conflict"});
    const create=(n:number)=>(team.execute(actor,{operation:"create-lead",args:{name:"Search "+n,projects:["/one"]}},clock()).result as {leadId:string}).leadId;
    const named=create(1);
    expect(pin(named,"two").ok).toBe(true);
    expect(addApprover(store,"bea",clock(),{name:"alex",token:auth.token}).ok).toBe(true);
    const bea={name:"bea",generation:store.accountOf("bea")!.generation};
    expect(team.execute(bea,{operation:"pins",args:{}},clock())).toMatchObject({result:{pins:[]}});
    for (const id of [personal,named]) {
      expect(team.execute(bea,{operation:"pin",args:{leadId:id,pinned:true,requestId:"one"}},clock())).toMatchObject({code:"forbidden"});
      expect(team.execute(bea,{operation:"crew",args:{leadId:id}},clock())).toMatchObject({code:"forbidden"});
    }
    const {conversationId,threadId}=team.execute(actor,{operation:"create-conversation",args:{
      leadId:named,title:"Search",visibility:"private",projects:["/one"],
    }},clock()).result as {conversationId:string;threadId:number};
    store.createTask({id:"search",title:"Search"},clock());
    store.placeTask(store.lookupRef("search")!.id,"/one",{},clock());
    const job=crew.register({thread:threadId,owner:"alex",repo:"/one",tasks:["search"],card:14,title:"Search"},clock());
    crew.db.prepare("UPDATE crew_board SET enabled=1 WHERE id=?").run(job);
    expect(crew.post(job,person,CrewPostInputSchema.parse({kind:"finding",body:"Found it."}),"result",clock()).ok).toBe(true);
    expect(team.execute(actor,{operation:"show",args:{conversationId}},clock()).snapshot?.crew?.groups)
      .toMatchObject([{job:"Search",posts:[{body:"Found it."}]}]);
    const reorder=(requestId:string)=>team.execute(actor,{operation:"reorder-pins",args:{expected:[personal,named],leadIds:[named,personal],requestId}},clock());
    expect(reorder("first")).toMatchObject({result:{pins:[{leadId:named},{leadId:personal}]}});
    expect(reorder("stale").ok).toBe(false);
    expect(reorder("first")).toMatchObject({result:{replayed:true}});
    expect(new TeamLeads(store,()=>["/two"]).execute(actor,{operation:"pins",args:{}},clock())).toMatchObject({result:{pins:[{leadId:personal}]}});
    for (let i=2;i<=19;i++) expect(pin(create(i),"p"+i).ok).toBe(true);
    const last=create(20);
    expect(pin(last,"cap").ok).toBe(false);
    store.appendLeadMessage({thread,turn:null,role:"operator",text:"Done."},clock());
    expect(store.startNewLeadThread("alex",{kind:"lead"},clock())).toMatchObject({closed:thread});
    expect(pin(personal,"gone").ok).toBe(false);
    expect(pin(last,"last").ok).toBe(true);
    expect(crew.db.prepare("SELECT thread FROM crew_pin WHERE thread=?").get(thread)).toBeUndefined();
  } finally {store.close();}
});

test("a pin its person can no longer open can be removed, takes no place, and is never shown", () => {
  const {store,crew,clock}=setup();
  try {
    const actor={name:"alex",generation:store.accountOf("alex")!.generation};
    const all=new TeamLeads(store,()=>["/one","/two"]), left=new TeamLeads(store,()=>["/one"]);
    const create=(name:string,project="/one")=>(all.execute(actor,{operation:"create-lead",args:{name,projects:[project]}},clock()).result as {leadId:string}).leadId;
    let request=0;
    const pin=(team:TeamLeads,leadId:string,pinned=true,who:Parameters<TeamLeads["execute"]>[0]=actor)=>
      team.execute(who,{operation:"pin",args:{leadId,pinned,requestId:"r"+request++}},clock());
    const stored=()=>crew.db.prepare("SELECT lead FROM crew_pin WHERE account='alex' ORDER BY position").all().map(r=>r.lead);
    const first=create("Secret one","/two"), second=create("Secret two","/two");
    const open=Array.from({length:18},(_,i)=>create("Search "+i));
    for (const id of [first,second,...open]) expect(pin(all,id).ok).toBe(true);
    // A token limited to one project neither removes the person's other pins nor makes room by dropping one.
    const next=create("Search 18");
    const limited={...actor,principal:{account:"alex",generation:actor.generation,scope:"act",projects:["/one"]} as NonNullable<Parameters<TeamLeads["execute"]>[0]["principal"]>};
    expect(pin(all,first,false,limited)).toMatchObject({code:"forbidden"});
    expect(pin(all,next,true,limited)).toMatchObject({code:"conflict"});
    expect(stored()).toEqual([first,second,...open]);
    // The project goes: its two pins stop counting, and one gives up its place to the new one.
    expect(pin(left,next).ok).toBe(true);
    expect(stored()).toEqual([second,...open,next]);
    expect(pin(left,first)).toMatchObject({code:"forbidden"});
    const removed=pin(left,second,false);
    expect(removed).toMatchObject({ok:true,result:{pins:[...open,next].map(leadId=>({leadId}))}});
    expect(JSON.stringify(removed)).not.toMatch(/Secret/);
    expect(stored()).toEqual([...open,next]);
    // Twenty the person can open is still the limit.
    expect(pin(left,create("Search 19")).ok).toBe(true);
    expect(pin(left,create("Search 20"))).toMatchObject({code:"conflict"});
  } finally {store.close();}
});

test("the signed-in Mac conversation carries the same job, meter and cursor through the engine contract", async () => {
  const { createDecisionServer } = await import("../serve.js");
  const { serverRequest } = await import("../../test/server-request.js");
  const { tmpdir } = await import("node:os");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { store, crew, board, post, clock, auth } = setup();
  const root = mkdtempSync(tmpdir()+"/crew-read-"), host = "127.0.0.1:46123";
  const server = createDecisionServer({ allowedHosts:[host], store, evidenceRoot:root, repos:["/one","/two"], clock });
  try {
    const thread = Number(crew.access(board,person)!.lead_thread_id);
    store.appendLeadMessage({thread,turn:null,role:"operator",text:"Review"},clock());
    const sent = post(person,"update");
    if (!sent.ok) throw Error(sent.message);
    const login = await serverRequest(server,"/login",{host,origin:"http://"+host,"content-type":"application/x-www-form-urlencoded"},
      {method:"POST",body:new URLSearchParams({name:"alex",token:auth.token}).toString()});
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const read = (cursor:string) => serverRequest(server,"/engine/chat?crewCursor="+cursor,{host,cookie});
    const first = await read("0");
    expect(first.status).toBe(200);
    expect(JSON.parse(first.body)).toMatchObject({leadId:"lead:"+thread,crew:{
      next:sent.post.id,groups:[{board,posts:[{body:"Search"}]}],meters:expect.arrayContaining([expect.objectContaining({board,taskMicrousd:0})]),
    }});
    expect(JSON.parse((await read(String(sent.post.id))).body).crew.groups).toEqual([]);
    expect((await read("0&crewCursor=1")).status).toBe(400);
  } finally { server.close(); store.close(); rmSync(root,{recursive:true,force:true}); }
});
