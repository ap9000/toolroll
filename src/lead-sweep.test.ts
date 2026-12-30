/**
 * Lead fan-out (docs/plans/lead-fan-out.md): one sweep card files N ordinary tasks under one shared brief and approves
 * each one's scope with one ceremony — all filed or none; a child the approval refuses stays filed and unapproved.
 */
import { setChatApproval } from "./chat-approval.js";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { openStore, type Store } from "./store.js";
import { addApprover } from "./scope.js";
import { verifyApproverStanding, type VerifiedApprover } from "./principal.js";
import { fileTaskProposal } from "./proposal.js";
import { prepareSharedAction, mintSharedActionReview, type ChatAction } from "./chat-actions.js";
import { executeLeadTool } from "./lead-tools.js";
import { confirmLeadProposal } from "./lead-doors.js";
import { Crew } from "./crew/board.js";
import { setupKey } from "./task-setup.js";
import { projectLeadCard } from "./engine-chat.js";
import { register } from "./runner.js";
import { acquire } from "./claim.js";
import { sweepLine, sweepTable } from "./lead-sweep.js";

describe("lead sweeps", () => {
  let root: string,
    repo: string,
    db: string,
    store: Store,
    who: VerifiedApprover,
    password: string,
    thread: number,
    session: number;
  const now = new Date("2026-09-17T12:00:00Z");
  let serial = 0;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "shared-chat-")));
    repo = join(root, "repo");
    db = join(root, "state.db");
    mkdirSync(repo);
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, "README.md"), "Action tests\n");
    execFileSync("git", ["-C", repo, "add", "."]);
    execFileSync("git", [
      "-C",
      repo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@localhost",
      "commit",
      "-qm",
      "seed",
    ]);
    store = openStore(db);
    const account = addApprover(store, "operator", now);
    if (!account.ok) throw Error("account");
    password = account.token;
    for (const phase of ["plan", "build", "review"] as const)
      store.setPhaseConfig(
        "installation",
        phase,
        "claude",
        "sonnet",
        "fixture",
        now,
      );
    const verified = verifyApproverStanding(
      store,
      "operator",
      store.accountOf("operator")!.generation,
      [repo],
    );
    if (!verified.ok) throw Error("identity");
    who = verified.who;
    session = store.mintLeadSession(
      {
        approver: who.name,
        approverGeneration: who.generation,
        credentialKey: "shared-fixture",
        ceilingMicrousd: 10000000,
        ceilingDigest: who.ceilingDigest,
        termsDigest: "fixture",
      },
      now,
    );
    thread = store.openLeadThread(who.name, who.ceilingDigest, now).thread.id;
  });
  afterEach(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  void fileTaskProposal;
  function task() {
    const id = `action-${++serial}`;
    const made = fileTaskProposal(
      store,
      {
        id,
        title: "Make acceptance clearer",
        repo,
        filedVia: "cli",
        planning: "skip",
      },
      now,
    );
    if (!made.ok) throw Error(made.message);
    return id;
  }
  function proposal(operation: ChatAction, input: Record<string, unknown>) {
    const payload = prepareSharedAction(
      store,
      who,
      operation,
      input,
      root,
      now,
    );
    const turn = store.openLeadTurn(
      {
        approver: who.name,
        session,
        thread,
        credentialKey: "shared-fixture",
        reservedMicrousd: 0,
        dailyTurns: 100,
        weeklyCeilingMicrousd: 10000000,
        deadlineMs: 60000,
      },
      now,
    );
    if (!turn.ok) throw Error(turn.reason);
    const started = store.startLeadTurn(turn.id, now);
    if (!started.ok) throw Error("start");
    const draft=(data:Record<string,unknown>)=>store.draftLeadProposal({
      thread,turn:turn.id,kind:"action",payload:data,ceilingDigest:who.ceilingDigest,
    },now);
    let id:number;
    if (operation==="crew_enable") {
      const result=executeLeadTool({store,who,thread,turn:turn.id,now,step:1,readDecisions:new Map(),
        draft:(_kind,data)=>draft(data)}, "propose_action",{operation,...input});
      if (!result.ok) throw Error(result.message);
      id=Number((result.body as {proposal:number}).proposal);
    } else id=draft({...payload});
    store.finalizeLeadTurn(
      turn.id,
      started.generation,
      {
        state: "answered",
        settledMicrousd: 0,
        tokensIn: 0,
        tokensOut: 0,
        message: { text: "Review the proposed action.", activity: "" },
      },
      now,
    );
    return id;
  }
  function confirm(id: number, secure = false, credential = password) {
    const review = secure
      ? mintSharedActionReview(store, who, id, root, now)
      : null;
    return confirmLeadProposal(store, who, id, now, { authority: "full", 
      via: secure ? "web" : "telegram",
      ...(secure ? { person: true } : {}),
      evidenceRoot: root,
      ...(review
        ? {
            confirm: true,
            actionReview: { nonce: review.nonce, password: credential },
          }
        : {}),
    });
  }
  const ITEMS = [{ title: "Router timeout", item: "The router times out after 30 seconds." }, { title: "Cache TTL", item: "Opus gets the 5-minute cache." }, { title: "Zero usage", item: "Tokens read 0 with a third-party model." }];
  const ACCEPTANCE = [{ id: "c1", statement: "Fixed with proof, or shown not reproducible.", evidence: ["check"] }];
  const sweepCard = (over: Record<string, unknown> = {}) => proposal("sweep_file", { repo, title: "Discord bug sweep", brief: "Reproduce first; not reproducible is a valid result.", items: ITEMS, acceptance: ACCEPTANCE, maxParallel: 2, ...over });

  test("one task on its own is refused only when the person asked for crew chat, never for a project's default", () => {
    const key = setupKey(who.name, repo);
    store.handle.prepare("INSERT INTO installation_fact(key,value,created_at) VALUES(?,?,?)")
      .run(key, JSON.stringify({setups:{project:{planning:"auto",communication:"crew"}}}), now.toISOString());
    const start = (communication:"auto"|"isolated"|"crew") => executeLeadTool({
      store, who, thread, turn:1, now, step:1, readDecisions:new Map(),
      setup:{planning:"auto",communication}, draft:()=>1,
    }, "propose_start", {repo:"r1",title:"Clarify the install steps"});
    expect(start("auto")).toMatchObject({ok:true});
    expect(start("crew")).toMatchObject({ok:false,message:expect.stringContaining("crew chat")});
    expect(start("isolated")).toMatchObject({ok:true});
  });

  test("a project default of crew chat gives a sweep one, and goes ahead without where a crew can't hold the job", () => {
    store.recordInstallationFact(setupKey(who.name, repo), JSON.stringify({ setups: { project: { planning: "dynamic", communication: "crew" } } }), now);
    const drafted: (string | undefined)[] = [];
    const propose = (tool: string, input: Record<string, unknown>, communication: "auto" | "crew" = "auto") => executeLeadTool({
      store, who, thread, turn: 1, now, step: 1, readDecisions: new Map(), setup: { planning: "auto", communication }, draft: (_kind, payload) => { drafted.push((payload as { request: { communication?: string } }).request.communication); return 1; },
    }, tool, { repo: "r1", ...input });
    const sweep = { title: "Bug sweep", brief: "Reproduce first.", items: ITEMS, acceptance: ACCEPTANCE, maxParallel: 2 };
    const big = { ...sweep, items: [...ITEMS, ...ITEMS].map((one, n) => ({ ...one, title: `${one.title} ${n}` })) };
    expect(propose("propose_sweep", sweep)).toMatchObject({ ok: true });
    expect(propose("propose_sweep", big)).toMatchObject({ ok: true });
    expect(propose("propose_sweep", { ...big, reason: "They share files", signals: ["shared-files"] })).toMatchObject({ ok: true });
    expect(drafted).toEqual(["crew", undefined, undefined]);
    // Asked for by the person, a job too big for a crew is still refused.
    expect(propose("propose_sweep", big, "crew")).toMatchObject({ ok: false, message: expect.stringContaining("five agents") });
  });

  test("the Lead cannot propose chat against the project's fixed setting", () => {
    const initial=sweepCard();
    expect(confirm(initial,true).ok).toBe(true);
    const sweep=store.sweepOfProposal(initial)!;
    store.handle.prepare("INSERT INTO installation_fact(key,value,created_at) VALUES(?,?,?)")
      .run(setupKey(who.name,repo), JSON.stringify({setups:{project:{planning:"auto",communication:"isolated"}}}),now.toISOString());
    expect(()=>proposal("crew_enable",{sweep,reason:"Shared files",signals:["shared-files"]})).toThrow(/separate/);
  });

  test("a saved workflow can keep a job separate even when the project uses chat",()=>{
    const flow=store.createFlow({repo,name:"Checkout",by:who.name,definitionJson:"{}"},now);
    const card=store.addFlowCard({flow,title:"Checkout",description:null,stage:"build",by:who.name,byKind:"person"},now);
    const crew=new Crew(store);
    const board=crew.register({thread,owner:who.name,repo,tasks:[task(),task()],card},now);
    const defaults={setups:{project:{planning:"auto",communication:"crew"},workflows:[{start:"saved-"+flow,setup:{planning:"auto",communication:"isolated"}}]}};
    store.handle.prepare("INSERT INTO installation_fact(key,value,created_at) VALUES(?,?,?)")
      .run(setupKey(who.name,repo),JSON.stringify(defaults),now.toISOString());
    expect(()=>proposal("crew_enable",{board,reason:"Shared files",signals:["shared-files"]})).toThrow(/separate/);
    crew.configure(board,true,now);
    expect(crew.boardOf({card})).toBe(board);
  });

  test("a newer chat request supersedes the previous one without changing the job until confirmation", () => {
    const initial = sweepCard();
    expect(confirm(initial,true).ok).toBe(true);
    const sweep = store.sweepOfProposal(initial)!;
    const details = {sweep,reason:"Three agents share the checkout code.",signals:["shared-files"],estimates:{presetIsolated:200000}};
    const first = proposal("crew_enable",details);
    const second = proposal("crew_enable",{...details,signals:["dependencies"]});
    expect(store.getLeadProposal(first)?.state).toBe("expired");
    expect(confirm(first).ok).toBe(false);
    expect(store.getLeadProposal(second)?.payload.state).toMatchObject({setup:{
      communication:"crew",reason:details.reason,signals:["dependencies"],estimateMicrousd:null,
      alternatives:expect.arrayContaining([expect.objectContaining({microusd:200000})]),
    }});
    const saved = store.getLeadProposal(second)!;
    // The apps show three lines and fold the rest: why, what changes, the cost.
    const terms = (saved.payload as {terms:string[]}).terms;
    expect(terms.slice(0,3)).toEqual([details.reason,"They share one chat, and you can read all of it.","Estimated cost unknown"]);
    expect(terms.slice(3)).toEqual(expect.arrayContaining(["Work and approvals stay the same.","Preset, separate · $0.20"]));
    expect(terms.filter(line=>line.startsWith("Estimated cost"))).toHaveLength(1);
    expect(projectLeadCard(saved,false,null).setup).toEqual((saved.payload.state as {setup:unknown}).setup);
    const crew = new Crew(store), lane = store.sweepTasks(sweep)[0]!.rootTask;
    expect(crew.boardOf({lane})).toBeNull();
    expect(confirm(second)).toMatchObject({ok:true});
    const board = crew.boardOf({lane})!;
    expect(board).toBeGreaterThan(0);
    crew.configure(board,false,now);
    const third = proposal("crew_enable",details);
    crew.configure(board,false,now);
    expect(confirm(third).ok).toBe(false);
    expect(crew.boardOf({lane})).toBeNull();
    expect(() => proposal("crew_enable",{...details,signals:["fan-out"]})).toThrow();
    expect(() => sweepCard({communication:"crew",items:[...ITEMS,...ITEMS]})).toThrow();
  });

  test("one card shows every item and the shared rules; a first tap alone does nothing; the person's own yes files and approves all", () => {
    const id = sweepCard({communication:"crew"});
    const saved = store.getLeadProposal(id)!.payload as { title: string; terms: string[] };
    expect(saved.title).toContain("Discord bug sweep");
    expect(saved.terms.join("\n")).toContain("Crew chat on");
    expect(store.handle.prepare("SELECT 1 FROM crew_board").get()).toBeUndefined();
    expect(saved.terms.join("\n")).toContain("Item 2 — Cache TTL: Opus gets the 5-minute cache.");
    expect(saved.terms.join("\n")).toContain("at most 2 running at once");
    // Nothing approved off-screen: the success test and the verdict line are on the card.
    expect(saved.terms.join("\n")).toContain("Success test 1 (c1): Fixed with proof, or shown not reproducible. — shown by check");
    expect(saved.terms.join("\n")).toContain("Start your handoff's conclusion with one line");
    expect(confirm(id)).toMatchObject({ ok: false, reason: "needs-confirm" });
    expect(store.sweepOfProposal(id)).toBeNull();
    const done = confirm(id, true);
    expect(done).toMatchObject({ ok: true });
    const sweep = store.sweepOfProposal(id)!;
    expect(store.getSweep(sweep)).toMatchObject({ title: "Discord bug sweep", maxParallel: 2, repo });
    const children = store.sweepTasks(sweep);
    expect(store.handle.prepare("SELECT lane_id FROM crew_member m JOIN crew_board b ON m.board_id=b.id WHERE b.enabled=1 ORDER BY lane_id").all()
      .map(r=>r.lane_id)).toEqual(children.map(child=>child.rootTask).sort());
    expect(children.map(one => one.label)).toEqual(ITEMS.map(one => one.title));
    for (const child of children) {
      expect(store.getScope(child.rootTask)?.goal).toContain("This item:");
      expect(store.scopeSealed(child.rootTask)).toBe(true);
      expect(store.sweepOfTask(child.rootTask)?.id).toBe(sweep);
    }
  });

  test("all or none: a child that can't be filed files nothing — refused already at the card (the dry run)", () => {
    expect(() => sweepCard({ acceptance: [{ id: "", statement: "", evidence: [] }] })).toThrow(/can't be filed/);
    expect(Number(store.handle.prepare("SELECT COUNT(*) AS n FROM task").get()!["n"])).toBe(0);
  });

  test("a person's own limits hold for each item: over them, it is filed and waits for its own approval", () => {
    setChatApproval(store, { approver: who.name, scope: repo, enabled: true, limits: { fullAccess: false, capMicrousd: 1 }, via: "test" }, now);
    const id = sweepCard();
    expect(confirm(id, true)).toMatchObject({ ok: true });
    for (const child of store.sweepTasks(store.sweepOfProposal(id)!)) expect(store.scopeSealed(child.rootTask)).toBe(false);
  });

  test("a project that keeps work from its requester: every child is filed and waits for its own approval", () => {
    store.setApprovalRules(repo, { notRequester: true, protectProject: false, protectedPaths: [] }, "operator", now);
    const done = confirm(sweepCard(), true);
    expect(done).toMatchObject({ ok: true });
    expect((done as { said: string }).said).toMatch(/0 of 3 approved; 3 wait for their own approval/);
    const sweep = Number(store.handle.prepare("SELECT id FROM lead_sweep ORDER BY id DESC LIMIT 1").get()!["id"]);
    for (const child of store.sweepTasks(sweep)) expect(store.scopeSealed(child.rootTask)).toBe(false);
  });

  test("a sweep is 2 to 20 items, and 1 to 8 at once", () => {
    expect(() => prepareSharedAction(store, who, "sweep_file", { repo, title: "t", brief: "b", items: [ITEMS[0]], acceptance: ACCEPTANCE, maxParallel: 2 }, root, now)).toThrow(/items|2 to 20/);
    expect(() => prepareSharedAction(store, who, "sweep_file", { repo, title: "t", brief: "b", items: ITEMS, acceptance: ACCEPTANCE, maxParallel: 9 }, root, now)).toThrow(/maxParallel|1 to 8/);
  });

  test("end to end: a 4-item sweep at 2 at once — the limit holds, the table reads it, cancel-the-rest stops what's open", () => {
    register(store, { name: "w1", host: "h", capacity: 9, repos: [repo], now, newToken: () => "tok-w1" });
    const items = [...ITEMS, { title: "Lost reply", item: "The latest reply is gone after a restart." }];
    const done = confirm(sweepCard({ items, maxParallel: 2 }), true);
    expect(done).toMatchObject({ ok: true });
    const sweep = Number(store.handle.prepare("SELECT id FROM lead_sweep ORDER BY id DESC LIMIT 1").get()!["id"]);
    const refs = store.sweepTasks(sweep).map(child => store.refFor("built-in", child.rootTask).id);
    expect(acquire(store, refs[0]!, "w1", { token: "tok-w1", now }).ok).toBe(true);
    expect(acquire(store, refs[1]!, "w1", { token: "tok-w1", now }).ok).toBe(true);
    expect(acquire(store, refs[2]!, "w1", { token: "tok-w1", now })).toMatchObject({ ok: false, reason: "sweep-limit", limit: 2 });
    const table = sweepTable(store, sweep, now, [repo], root)!;
    expect(table.rows.map(row => row.label)).toEqual(items.map(one => one.title));
    expect(sweepLine(table)).toMatch(/^0 of 4 settled/);
    // The lead reads it as facts, and drafts "cancel the rest" as one card.
    const cancel = prepareSharedAction(store, who, "sweep_cancel_rest", { sweep }, root, now);
    expect(cancel.terms.join("\n")).toMatch(/Cancels 4 unfinished items/);
  });

  test("each child's permissions and limits are on the card, and a default changed before confirm approves nothing (review r1 #1)", () => {
    const id = sweepCard();
    const saved = store.getLeadProposal(id)!.payload as { terms: string[] };
    expect(saved.terms.join("\n")).toMatch(/Every item — Agent permissions and limits:/);
    // The project's build model changes after the person read the card.
    store.setPhaseConfig("installation", "build", "claude", "opus", "changed", now);
    // The secure review itself sees the card is stale: nothing is filed or approved.
    expect(() => confirm(id, true)).toThrow(/changed/);
    expect(store.sweepOfProposal(id)).toBeNull();
    expect(Number(store.handle.prepare("SELECT COUNT(*) AS n FROM task").get()!["n"])).toBe(0);
  });

  test("cancel-the-rest says what it couldn't cancel, never reports success over it (review r1 #2)", () => {
    register(store, { name: "w2", host: "h", capacity: 9, repos: [repo], now, newToken: () => "tok-w2" });
    expect(confirm(sweepCard(), true)).toMatchObject({ ok: true });
    const sweep = Number(store.handle.prepare("SELECT id FROM lead_sweep ORDER BY id DESC LIMIT 1").get()!["id"]);
    const first = store.sweepTasks(sweep)[0]!;
    // Claimed, but no build has started: it can't be cancelled yet, and the card must say so.
    expect(acquire(store, store.refFor("built-in", first.rootTask).id, "w2", { token: "tok-w2", now }).ok).toBe(true);
    const id = proposal("sweep_cancel_rest", { sweep });
    const done = confirm(id) as { ok: boolean; said: string };
    expect(done.ok).toBe(true);
    expect(done.said).toMatch(/Cancelled 2 items\./);
    expect(done.said).toMatch(new RegExp(`Not cancelled: ${first.label} \\(`));
    expect(store.getTask(first.rootTask)?.state).not.toBe("cancelled");
  });
});
