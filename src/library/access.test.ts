import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, test } from "vitest";
import { openStore, type Store } from "../store.js";
import { authorizeItem, libraryActor, libraryIdentity } from "./access.js";
import { libraryList } from "./search.js";

let store: Store, root: string, a: string, b: string;
const now = new Date("2026-12-12T12:00:00Z");
const actor = (name: string) => libraryActor(store, name, 1, () => true)!;
function item(id: string, repo: string | null, owner: string, audience: string, summary = "budget for spring") {
  store.handle.prepare(`INSERT INTO library_item(id,kind,scope,repo,project_identity,owner,audience,created_by_kind,title,summary,created_at,updated_at)
    VALUES(?,'page',?,?,?,?,?,'person',?,?,?,?)`).run(id,repo ? "project" : "general",repo,repo ? libraryIdentity(repo) : null,owner,audience,id,summary,now.toISOString(),now.toISOString());
  store.handle.prepare("INSERT INTO library_search_doc(item_id,object_ref,revision,policy_key,title,body) VALUES(?,?,1,'1',?,?)").run(id,id,id,summary);
}
function grant(id: string, name: string) {
  store.handle.prepare("INSERT INTO library_grant VALUES(?,?,'editor',1,1,'owner',?,NULL)").run(id,name,now.toISOString());
}
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(),"library-")));
  store = openStore(join(root,"test.db"));
  a = join(root,"a"); b = join(root,"b");
  for (const path of [a,b]) {
    mkdirSync(join(path,".git"),{ recursive:true });
    store.upsertProject(path,path.slice(-1),now);
  }
  for (const [name, projects] of Object.entries({ operator:null, owner:[a,b], member:[a], viewer:[a], guest:[] })) {
    store.handle.prepare("INSERT INTO approver(name,credential_hash,added_at,projects_json,role) VALUES(?,'unused',?,?,?)")
      .run(name,now.toISOString(),projects && JSON.stringify(projects),name === "viewer" ? "viewer" : "approver");
  }
});
afterEach(() => { store.close(); rmSync(root,{recursive:true,force:true}); });

test("private is owner only, General never inherits installation or project membership, and role caps survive grants", () => {
  item("mine",null,"owner","private");
  item("shared",null,"owner","shared");
  item("project",a,"owner","project");
  for (const name of ["operator","member","viewer","guest"]) {
    grant("mine",name);
    expect(authorizeItem(actor(name),"mine","read")).toBe(false);
    expect(authorizeItem(actor(name),"shared","read")).toBe(false);
    grant("shared",name);
    expect(authorizeItem(actor(name),"shared","read")).toBe(true);
    expect(authorizeItem(actor(name),"shared","edit")).toBe(name !== "viewer");
    expect(authorizeItem(actor(name),"project","read")).toBe(name !== "guest");
  }
  expect(authorizeItem(actor("owner"),"mine","read")).toBe(true);
  expect(authorizeItem(actor("owner"),"project","read",actor("guest"))).toBe(false);
  const member = actor("member");
  store.handle.exec("UPDATE library_grant SET revoked_at='now' WHERE account='member'");
  expect(authorizeItem(member,"shared","read")).toBe(false);
  store.handle.exec("UPDATE approver SET projects_json='[]' WHERE name='member'");
  expect(authorizeItem(member,"project","read")).toBe(false);
  store.handle.exec("UPDATE approver SET generation=2 WHERE name='owner'");
  expect(libraryActor(store,"owner",1,()=>true)).toBeNull();
});

test("hidden rows cannot change scoped FTS hit order, snippets, counts or filter choices", () => {
  item("budget",a,"owner","project");
  item("forecast",a,"owner","project","a longer budget budget budget");
  for (const name of ["owner","operator","guest","viewer","member"]) {
    const reader = actor(name);
    const list = () => libraryList(reader,{q:"budget"},now);
    const before = list();
    if (name !== "guest") expect(before.items.map(one=>one.id)).toEqual(["budget","forecast"]);
    item("hidden-"+name,b,name === "owner" ? "operator" : "owner","private","budget secret");
    item("general-"+name,null,name === "owner" ? "operator" : "owner","private","budget secret");
    expect(list()).toEqual(before);
    store.handle.prepare("DELETE FROM library_item WHERE id IN (?,?)").run("hidden-"+name,"general-"+name);
  }
  const member = actor("member");
  const before = libraryList(member,{q:"budget"},now);
  item("other",b,"owner","project");
  expect(libraryList(member,{q:"budget"},now)).toEqual(before);
  store.handle.exec("UPDATE approver SET revoked_at='now' WHERE name='member'");
  expect(libraryList(member,{q:"budget"},now).items).toEqual([]);
});

test("losing and regaining membership cannot restore an old editor grant", () => {
  item("shared",a,"owner","project");
  grant("shared","member");
  expect(authorizeItem(actor("member"),"shared","edit")).toBe(true);
  expect(store.setAccountProjects("member",[],"operator",now).ok).toBe(true);
  expect(store.setAccountProjects("member",[a],"operator",now).ok).toBe(true);
  const back = libraryActor(store,"member",store.accountOf("member")!.generation,()=>true)!;
  expect(authorizeItem(back,"shared","read")).toBe(true);
  expect(authorizeItem(back,"shared","edit")).toBe(false);
});

test("General, project, creator, state and time filters compose and respect audience boundaries", () => {
  item("plan",null,"owner","shared");
  grant("plan","guest");
  item("project",a,"owner","project");
  store.handle.exec("UPDATE library_item SET actor_ref=owner; UPDATE library_item SET archived_at='t' WHERE id='project'");
  const owner = actor("owner");
  expect(libraryList(owner,{project:"general",maker:"me",updated:"week",kind:"page",state:"active"},now).items.map(i=>i.id)).toEqual(["plan"]);
  expect(libraryList(owner,{project:libraryIdentity(a)!,state:"archived"},now).items.map(i=>i.id)).toEqual(["project"]);
  expect(libraryList(owner,{updated:"day"},new Date(now.getTime()+86400001)).count).toBe(0);
  store.handle.exec("UPDATE library_grant SET since_revision=2");
  expect(libraryList(actor("guest"),{},now).items[0]?.snippet).toBe("");
  expect(libraryList(actor("guest"),{q:"budget"},now).count).toBe(0);
  store.handle.exec("UPDATE library_search_doc SET revision=2");
  expect(libraryList(actor("guest"),{q:"budget"},now).count).toBe(1);
  expect(libraryList(actor("guest"),{},now).items[0]?.snippet).toBe("budget for spring");
  store.handle.exec("UPDATE library_item SET acl_version=2");
  expect(libraryList(actor("guest"),{},now).count).toBe(0);
});

test("commenters, read-only demo sessions and a changed console ceiling cannot acquire edit authority", () => {
  item("design",a,"owner","project");
  grant("design","member");
  store.handle.exec("UPDATE library_grant SET role='commenter'");
  const person = actor("member");
  expect(authorizeItem(person,"design","comment")).toBe(true);
  expect(authorizeItem(person,"design","edit")).toBe(false);
  expect(authorizeItem(person,"design","manage")).toBe(false);
  const limited = libraryActor(store,"member",1,()=>false)!;
  expect(authorizeItem(limited,"design","read")).toBe(false);
  expect(libraryList(limited,{},now).projects).toEqual([]);
  store.recordInstallationFact("demo","yes",now);
  expect(authorizeItem(actor("owner"),"design","edit")).toBe(false);
  expect(libraryList(person,{q:"budget"},now).count).toBe(0);
});
