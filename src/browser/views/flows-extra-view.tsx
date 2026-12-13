import { useRef, useState } from "react";
import { BRAND_ICONS, type BrandIconId } from "../../brand-icons.js";
import { BrandIcon } from "../brand-mark.js";
import {
  KActs, KButton, KChip, KComposer, KCount, KDisclose, KDoc, KDocHeader, KDock, KEmpty, KFacts, KField,
  KGroup, KIcon, KInfoLine, KInput, KLinkButton, KLinkSeg, KNote, KNotice, KOverlay, KPhoneHeader,
  KPageHeader, KRow, KSelect, KTextarea,
} from "../ui/kit/index.js";
import { PostForm, ReauthProof, StepUpField } from "../ui/index.js";
import { threadWhen, whenTitle } from "./when.js";
import type {
  BrowserFlowImportView, BrowserFlowsListView, BrowserGalleryUseView, BrowserKitView,
  BrowserNewFlowView, BrowserRecipeEditorView, BrowserRecipePreviewView, BrowserRecipeRunView,
  BrowserSubagentDetailView, BrowserSubagentsListView,
} from "./extra-types.js";

const BRAND_ALIASES: Record<string, BrandIconId> = {
  atlassian: "jira", "chrome-devtools": "chrome", codex: "openai", "microsoft-teams": "teams", "better-stack": "betterstack",
};

function BrandMark({ name, label, connected }: { name: string; label: string; connected: boolean }) {
  const key = name.toLowerCase().replace(/^agent:/, "").replace(/^mcp:.*:/, "");
  const iconId = Object.hasOwn(BRAND_ICONS, key) ? (key as BrandIconId) : (BRAND_ALIASES[key] ?? null);
  const letter = (label.trim().match(/[\p{L}\p{N}]/u)?.[0] ?? "?").toUpperCase();
  return (
    <span className="brand-mark" data-connected={String(connected)} {...(iconId === null ? { "data-letter": "" } : {})} aria-hidden="true">
      {iconId === null ? letter : <BrandIcon id={iconId} />}
    </span>
  );
}

const NEW_FLOW_GROUPS: ReadonlyArray<readonly [string, string]> = [
  ["all", "All"], ["track", "Watch & triage"], ["fix", "Keep things working"], ["report", "Research & reports"],
  ["kits", "With an agent"], ["recipes", "One-time work"], ["starters", "Starter flows"],
];

const EVIDENCE_KINDS = [
  ["check", "Passing tests or commands"],
  ["changed-path", "Changed files"],
  ["screenshot", "Screenshot"],
  ["manual-review", "Reviewer assessment"],
] as const;

const SUBAGENT_TOOL_USES = [
  ["free", "Do it"],
  ["limit", "Do it, up to a limit"],
  ["ask", "Ask first"],
  ["never", "Never"],
] as const;

const OUTDATED_OPTIONS: ReadonlyArray<readonly [string, string]> = [
  ["npm outdated", "npm (Node)"],
  ["pip list --outdated", "pip (Python)"],
  ["cargo outdated", "Cargo (Rust)"],
  ["bundle outdated", "Bundler (Ruby)"],
  ["go list -u -m all", "Go modules"],
];

function ProjectField({ projects, current, id }: { projects: readonly { path: string; name: string }[]; current: string | null; id: string }) {
  if (projects.length <= 1) return <input type="hidden" name="repo" value={projects[0]?.path ?? current ?? ""} />;
  return (
    <KField label="Project">
      {({ id: fieldId }) => (
        <KSelect id={id || fieldId} name="repo" defaultValue={current ?? projects[0]!.path} wide items={projects.map(p => [p.path, p.name] as const)} />
      )}
    </KField>
  );
}

export function FlowsListView({ view }: { view: BrowserFlowsListView }) {
  const [menuTrigger, setMenuTrigger] = useState<HTMLElement | null>(null);
  const [importTrigger, setImportTrigger] = useState<HTMLElement | null>(null);
  const [fileName, setFileName] = useState("No file chosen");
  const [docText, setDocText] = useState("");
  const [urlText, setUrlText] = useState("");
  const [fileError, setFileError] = useState("");
  const importFormRef = useRef<HTMLFormElement>(null);

  const making = view.canCreate && view.projects.length > 0;
  const projectHref = (repo: string | null) => repo === null ? "/flows" : `/flows?project=${encodeURIComponent(repo)}`;
  const chipFor = (c: BrowserFlowsListView["groups"][number]["rows"][number]["chip"]) => {
    if (c.tone === "running") return <KChip word={c.label} tone="live" />;
    if (c.tone === "failed") return <KChip word={c.label} tone="failed" />;
    if (c.tone === "finished") return <KChip word={c.label} tone="done" />;
    if (c.tone === "ask") return <KChip word={c.label} tone="ask" />;
    return <KChip word={c.label} dot={c.dot} />;
  };

  return (
    <div className="fl-page" data-kit-page="">
      <KPageHeader
        title="Flows"
        right={
          <>
            {view.projects.length > 1 && (
              <KLinkSeg
                label="Project"
                current={view.scope ?? "all"}
                items={[{ key: "all", label: "All", href: "/flows" }, ...view.projects.map(p => ({ key: p.path, label: p.name, href: projectHref(p.path) }))]}
              />
            )}
            <KButton variant="ghost" sm iconOnly="more" label="More" onClick={e => setMenuTrigger(e.currentTarget)} />
            {making && <KLinkButton variant="primary" sm lead="plus" label="New flow" href="/flows/new" />}
          </>
        }
      />
      <div className="fl-pbar k-phone-only">
        {view.projects.length > 1 ? (
          <form method="get" action="/flows">
            <KSelect
              name="project"
              aria-label="Project"
              value={view.scope ?? ""}
              wide
              items={[["", "All projects"], ...view.projects.map(p => [p.path, p.name] as const)]}
              onChange={e => e.currentTarget.form?.requestSubmit()}
            />
          </form>
        ) : <span className="k-grow" />}
        <KButton variant="outline" iconOnly="more" label="More" onClick={e => setMenuTrigger(e.currentTarget)} />
      </div>
      {view.problem !== null && <div className="fl-say"><KNotice>{view.problem}</KNotice></div>}

      {view.totalFlows === 0 ? (
        <>
          <KEmpty
            title="No flows yet."
            text="A flow repeats work for you: run your tests every night, turn labelled issues into pull requests, draft replies to support mail."
            action={making ? (
              <KActs>
                <KLinkButton sm href="/flows/new" label="Browse templates" />
                <KButton variant="ghost" sm label="Import a flow file" onClick={e => setImportTrigger(e.currentTarget)} />
              </KActs>
            ) : undefined}
          />
          {making && (
            <div className="fl-try">
              <PostForm action="/flows/example">
                <span className="k-note">Or see one work: Claude drafts a reply to a sample customer question for you to approve.</span>
                {view.projects.length === 1 ? <input type="hidden" name="repo" value={view.projects[0]!.path} />
                  : <KSelect name="repo" aria-label="Project" sm items={view.projects.map(p => [p.path, p.name] as const)} />}
                <KButton sm type="submit" label="Try an example" />
              </PostForm>
            </div>
          )}
        </>
      ) : view.groups.every(g => g.rows.length === 0) ? (
        <KEmpty
          title={`No flows in ${view.projects.find(p => p.path === view.scope)?.name ?? "this project"}.`}
          action={<KLinkButton variant="ghost" sm href="/flows" label="Show all projects" />}
        />
      ) : (
        <div className="fl-rows" aria-label="Flows">
          {view.groups.filter(g => g.rows.length > 0).map(group => (
            <div key={group.key}>
              <KGroup label={group.label} count={<KCount n={group.rows.length} />} />
              {group.rows.map(row => (
                <div key={row.id} data-flow={row.id}>
                  <KRow
                    href={row.href}
                    chip={chipFor(row.chip)}
                    title={row.name}
                    desc={row.desc}
                    wait={row.wait}
                    meta={
                      <>
                        {row.projectName !== null && <span>{row.projectName}</span>}
                        {row.nextWords !== null && <span className="k-num">Next {row.nextWords}</span>}
                      </>
                    }
                    action={row.action !== null ? <KLinkButton sm href={row.action.href} label={row.action.label} /> : undefined}
                  />
                </div>
              ))}
            </div>
          ))}
          {making && <p className="k-foot"><KButton variant="ghost" sm label="Import a flow file" onClick={e => setImportTrigger(e.currentTarget)} /></p>}
        </div>
      )}

      {menuTrigger && (
        <KOverlay kind="menu" title="More" trigger={menuTrigger} onClose={() => setMenuTrigger(null)}>
          {making && (
            <button type="button" onClick={() => { const t = menuTrigger; setMenuTrigger(null); setImportTrigger(t); }}>
              Import a flow file…
            </button>
          )}
          <a href="/flows/new?group=kits">Starter kits</a>
          <a href="/settings/lead/subagents">Subagents</a>
        </KOverlay>
      )}
      {making && importTrigger && (
        <KOverlay kind="drawer" title="Import a flow file" trigger={importTrigger} onClose={() => setImportTrigger(null)}>
          <PostForm
            ref={importFormRef}
            action="/flows/import"
            className="fl-imp"
            data-flow-import=""
            onSubmit={e => {
              if (docText.trim() === "" && urlText.trim() === "") {
                e.preventDefault();
                setFileError("Choose a flow file or give its address.");
              }
            }}
          >
            <KNote>A flow file from another Toolroll, a teammate or a gist. Nothing runs until you import it, and any script it brings waits for your approval.</KNote>
            <ProjectField projects={view.projects} current={view.scope} id="fl-imp-project" />
            <div className="k-field">
              <span className="k-label">File</span>
              <div className="fl-file">
                <label className="k-btn k-btn-outline k-btn-sm">
                  <input
                    type="file"
                    accept=".json,application/json"
                    data-flow-file=""
                    onChange={e => {
                      const file = e.currentTarget.files?.[0];
                      setDocText("");
                      setFileError("");
                      if (!file) { setFileName("No file chosen"); return; }
                      if (file.size > view.maxFileBytes) {
                        setFileError(`That file is too big: a flow file is at most ${view.maxFileBytes / 1024} KB.`);
                        e.currentTarget.value = "";
                        setFileName("No file chosen");
                        return;
                      }
                      setFileName(file.name);
                      void file.text().then(v => setDocText(v));
                    }}
                  />
                  <span className="k-face">Choose a file</span>
                </label>
                <span className="k-note" data-flow-file-name="">{fileName}</span>
              </div>
            </div>
            <textarea name="document" hidden readOnly value={docText} data-flow-document="" />
            <KField label="Or its address">
              {({ id }) => (
                <KInput
                  id={id}
                  name="url"
                  type="url"
                  inputMode="url"
                  placeholder="https://gist.github.com/…"
                  value={urlText}
                  onChange={e => setUrlText(e.target.value)}
                />
              )}
            </KField>
            {fileError !== "" && <KNotice>{fileError}</KNotice>}
            <KActs><KButton type="submit" label="Preview import" /></KActs>
          </PostForm>
        </KOverlay>
      )}
      {making && <KDock><KLinkButton variant="primary" lead="plus" label="New flow" href="/flows/new" /></KDock>}
    </div>
  );
}

export function FlowImportView({ view }: { view: BrowserFlowImportView }) {
  return (
    <div className="fl-page" data-kit-page="">
      <KPhoneHeader title={`Import ${view.fileName}`} back="/flows" />
      <KDoc>
        <KDocHeader title={`Import ${view.fileName}`} back={["/flows", "Flows"]} meta={`Into ${view.projectName}. Nothing is made until you import it.`} same />
        {view.problem !== null && <KNotice>{view.problem}</KNotice>}
        {view.plan !== null && (
          <>
            {view.plan.about !== null && <KNote>{view.plan.about}</KNote>}
            <section className="k-sec">
              <h3>Steps</h3>
              <KInfoLine>Its instructions come from the file, not from you: read what each step is asked before you import.</KInfoLine>
              {view.plan.steps.length > 0 && <ul className="fl-terms">{view.plan.steps.map((s, i) => <li key={i}>{s}</li>)}</ul>}
            </section>
            {view.plan.triggers.length > 0 && (
              <section className="k-sec">
                <h3>Triggers</h3>
                <ul className="fl-terms">{view.plan.triggers.map((t, i) => <li key={i}>{t}</li>)}</ul>
              </section>
            )}
            {(view.plan.scripts.length > 0 || view.plan.kept.length > 0) && (
              <section className="k-sec">
                <h3>Scripts</h3>
                <ul className="fl-terms">
                  {view.plan.scripts.map((s, i) => (
                    <li key={i}>
                      {s.text}
                      {s.body !== null && <KDisclose summary="Show the script"><pre className="k-mono">{s.body}</pre></KDisclose>}
                    </li>
                  ))}
                  {view.plan.kept.map((k, i) => <li key={`k-${i}`}>{k}</li>)}
                </ul>
              </section>
            )}
            <section className="k-sec">
              <h3>Good to know</h3>
              <ul className="fl-terms">{view.plan.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>
            </section>
          </>
        )}
        <PostForm action="/flows/import" className="fl-pv-form" id="fl-pv-form">
          <input type="hidden" name="repo" value={view.repo} />
          <input type="hidden" name="previewed" value={view.previewed} />
          <textarea name="document" hidden readOnly value={view.document} />
          {view.parameters.length > 0 && (
            <fieldset>
              <legend>Fill in</legend>
              {view.parameters.map(p => (
                <KField key={p.id} label={p.optional ? `${p.about} (optional)` : p.about}>
                  {({ id }) => <KInput id={id} name={`param.${p.id}`} defaultValue={p.value} maxLength={200} autoComplete="off" />}
                </KField>
              ))}
            </fieldset>
          )}
          <KActs>
            {view.plan !== null && <KButton variant="primary" type="submit" docked name="confirm" value="yes" label="Import flow" />}
            {view.parameters.length > 0 && (
              <KButton variant={view.plan === null ? "primary" : "outline"} type="submit" name="confirm" value="" label={view.plan === null ? "Preview" : "Update preview"} />
            )}
            <KLinkButton variant="ghost" href="/flows" label="Cancel" />
          </KActs>
        </PostForm>
      </KDoc>
      {view.plan !== null && <KDock><KButton variant="primary" type="submit" form="fl-pv-form" name="confirm" value="yes" label="Import flow" /></KDock>}
    </div>
  );
}

function StepStrip({ steps }: { steps: readonly { name: string; highlight: boolean }[] }) {
  return (
    <ol className="gallery-steps" aria-label="Steps">
      {steps.map((step, i) => (
        <li key={i}>
          {i > 0 && <span aria-hidden="true">→</span>}
          {step.highlight ? <b>{step.name}</b> : step.name}
        </li>
      ))}
    </ol>
  );
}

export function NewFlowView({ view }: { view: BrowserNewFlowView }) {
  const [describe, setDescribe] = useState(view.ask.value);
  const [projectName, setProjectName] = useState(view.projects.find(p => p.path === view.repo)?.name ?? view.projects[0]?.name ?? "");
  const groupKey = NEW_FLOW_GROUPS.some(([k]) => k === view.group) ? view.group : "all";
  const show = (key: string) => groupKey === "all" || groupKey === key;
  const keepHref = (key: string) => {
    const q = new URLSearchParams({ ...(key === "all" ? {} : { group: key }), ...(view.repo === null ? {} : { repo: view.repo }) }).toString();
    return `/flows/new${q ? `?${q}` : ""}`;
  };

  return (
    <div className="fl-new" data-kit-page="">
      <KPhoneHeader title="New flow" back="/flows" />
      <KDoc>
        <KDocHeader title="New flow" back={["/flows", "Flows"]} meta={view.canUse ? "Describe it in a sentence, or start from a template." : "An approver creates flows."} same />
        {view.problem !== null ? <KNotice>{view.problem}</KNotice> : view.said !== null ? <KInfoLine>{view.said}</KInfoLine> : null}
        {view.canUse && (
          <section className="k-sec" aria-labelledby="fl-dh">
            <h3 id="fl-dh">Describe what you want</h3>
            <form method="get" action="/flows/new" id="fl-ask-form">
              <input type="hidden" name="project" value={projectName} />
              <KComposer
                id="fl-ask"
                name="describe"
                label="What should happen"
                rows={3}
                value={describe}
                onChange={setDescribe}
                onSend={() => {}}
                submit
                gate={false}
                sendLabel="Draft the flow"
                placeholder="Every night, run npm run e2e. When it fails, find the cause, fix it and open a pull request."
                {...(view.projects.length > 0 ? { project: { current: projectName, items: view.projects.map(p => p.name) } } : {})}
                onProject={setProjectName}
                error={view.ask.error}
                note="Opens in chat: your lead drafts it for you to check. Nothing runs until you create it."
              />
            </form>
          </section>
        )}
        <section className="k-sec" aria-labelledby="fl-th">
          <div className="fl-th">
            <h3 id="fl-th">Start from a template</h3>
            <span className="k-desk-only">
              <KLinkSeg label="Templates" current={groupKey} items={NEW_FLOW_GROUPS.map(([key, label]) => ({ key, label, href: keepHref(key) }))} />
            </span>
            <span className="k-phone-only fl-tsel">
              <form method="get" action="/flows/new">
                {view.repo !== null && <input type="hidden" name="repo" value={view.repo} />}
                <KSelect name="group" aria-label="Templates" value={groupKey} wide items={NEW_FLOW_GROUPS} onChange={e => e.currentTarget.form?.requestSubmit()} />
              </form>
            </span>
          </div>
          <div className="fl-tlist">
            {view.templateGroups.filter(g => show(g.id)).map(group => (
              <div key={group.id} data-group={group.id}>
                <KGroup label={group.label} count={<KCount n={group.rows.length} />} />
                {group.rows.map(row => (
                  <div key={row.id} className="fl-trow" data-template={row.id}>
                    <div className="fl-tmain">
                      <b>{row.name}</b>
                      <span className="fl-tp">{row.promise}</span>
                      <span className="fl-tline">
                        <StepStrip steps={row.steps} />
                        {row.tools.length > 0 && (
                          <ul className="gallery-tools" aria-label="Tools">
                            {row.tools.map(t => (
                              <li key={t.id} data-tool={t.id} data-state={t.state ?? "unknown"}>
                                <BrandMark name={t.id.replace(/-desktop$/, "")} label={t.label} connected={t.state === "connected"} />
                                <span>{t.label}{t.state === "open" ? " (not connected)" : ""}</span>
                              </li>
                            ))}
                          </ul>
                        )}
                        {row.needsWords !== "" && <span>· {row.needsWords}</span>}
                      </span>
                    </div>
                    <div className="fl-ta">{row.href !== null && <KLinkButton sm href={row.href} aria-label={`Use ${row.name}`} label="Use this" />}</div>
                  </div>
                ))}
              </div>
            ))}
            {show("kits") && (
              <div data-group="kits">
                <KGroup label="With an agent" count={<KCount n={view.kits.length} />} />
                {view.kits.map(kit => (
                  <div key={kit.id} className="fl-trow" data-kit={kit.id}>
                    <div className="fl-tmain">
                      <b>{kit.name}</b>
                      <span className="fl-tp">{kit.promise}</span>
                      <span className="fl-tline">{kit.line}</span>
                    </div>
                    <div className="fl-ta">{kit.href !== null && <KLinkButton sm href={kit.href} label={kit.actionLabel} />}</div>
                  </div>
                ))}
              </div>
            )}
            {show("recipes") && (
              <div>
                <KGroup label={view.recipes.projectName === null ? "One-time work" : `One-time work in ${view.recipes.projectName}`} count={<KCount n={view.recipes.rows.length} />} />
                {view.recipes.error !== null ? <KNotice>{view.recipes.error}</KNotice> : (
                  <>
                    <div data-group="recipes">
                      {view.recipes.rows.map(r => (
                        <div key={`${r.id}-${r.revision}`} className="fl-trow" data-recipe-card="" data-recipe={r.id}>
                          <div className="fl-tmain">
                            <b>{r.name}</b>
                            <span className="fl-tp">{r.description}</span>
                            <span className="fl-tline">{r.line}</span>
                          </div>
                          <div className="fl-ta">{r.href !== null && <KLinkButton sm href={r.href} aria-label={`Use ${r.name}`} label="Use this" />}</div>
                        </div>
                      ))}
                    </div>
                    <div className="fl-recipe-more">
                      {view.recipes.project === null ? <KNote>Open a project to use, save or import a recipe.</KNote> : (
                        <>
                          <p className="k-acts fl-recipe-acts"><KLinkButton sm href="/recipes/new" label="Create a recipe" /></p>
                          <KDisclose summary="Import a shared recipe">
                            <PostForm action="/recipes/import" className="fl-recipe-import">
                              <input type="hidden" name="projectRevision" value={String(view.recipes.revision)} />
                              <input type="hidden" name="repo" value={view.recipes.project} />
                              <KField label="Recipe JSON" hint="Paste exported recipe JSON. You review it in this project before any work is made.">
                                {({ id }) => <KTextarea id={id} name="document" rows={6} required maxLength={32768} spellCheck={false} />}
                              </KField>
                              <KActs><KButton type="submit" label="Review imported recipe" /></KActs>
                            </PostForm>
                          </KDisclose>
                        </>
                      )}
                      {view.recipes.recent.length > 0 && (
                        <KDisclose summary={`Made from recipes lately (${view.recipes.recent.length})`}>
                          <div className="fl-recipe-recent">
                            {view.recipes.recent.map((one, i) => <a key={i} href={one.href}><span>{one.name}</span><span className="k-note">{one.state}</span></a>)}
                          </div>
                        </KDisclose>
                      )}
                    </div>
                  </>
                )}
              </div>
            )}
            {show("starters") && view.starters !== null && (
              <div>
                <KGroup label={`Starter flows for ${view.starters.projectName}`} />
                <div data-group="starters">
                  {view.starters.rows.map(s => (
                    <div key={s.id} id={`starter-${s.id}`} className="fl-trow" data-starter={s.id} data-suggested={String(s.id === view.starters!.suggested && s.onFlowId === null)}>
                      <div className="fl-tmain">
                        <b>{s.name}</b>
                        <span className="fl-tp">{s.summary}</span>
                        <span className="fl-tline">
                          {s.onFlowId !== null ? <KChip word="On" tone="done" /> : s.blocked !== null ? <span>{s.blocked}</span> : (
                            <span><ul className="fl-starter-does">{s.does.map((w, i) => <li key={i}>{w}</li>)}</ul><span className="fl-starter-never">{s.never}</span></span>
                          )}
                        </span>
                      </div>
                      <div className="fl-ta">
                        {s.onFlowId !== null ? <KLinkButton sm href={`/flows/${s.onFlowId}`} label="Open flow" />
                          : s.blocked === null && view.starters!.canSwitch && (
                            <PostForm action="/settings/flows/on">
                              <input type="hidden" name="repo" value={view.starters!.repo} />
                              <input type="hidden" name="starter" value={s.id} />
                              <KButton sm type="submit" aria-label={`Switch on ${s.name}`} label="Switch on" />
                            </PostForm>
                          )}
                      </div>
                    </div>
                  ))}
                </div>
                {!view.starters.canSwitch && view.starters.rows.some(s => s.onFlowId === null) && <KNote>An approver switches these on.</KNote>}
              </div>
            )}
            {view.blankHref !== null && <p className="k-note fl-blank"><a href={view.blankHref}>Start from a blank flow</a></p>}
          </div>
        </section>
      </KDoc>
      {view.canUse && <KDock><KButton variant="primary" type="submit" form="fl-ask-form" label="Draft the flow" /></KDock>}
    </div>
  );
}

function ConnectToolStepUp() {
  const [password, setPassword] = useState("");
  return <StepUpField proof="tools-connect" value={password} onChange={setPassword} />;
}

export function GalleryUseView({ view }: { view: BrowserGalleryUseView }) {
  const missing = view.tools.filter(t => t.state !== "connected" && t.state !== "taken");
  const toolStateLabel: Record<"connected" | "open" | "taken", string> = { connected: "Connected", open: "Not connected", taken: "Added another way" };
  const creates = view.preview !== null;

  return (
    <div className="fl-use" data-kit-page="" data-gallery-template={view.template.id}>
      <KPhoneHeader title={view.template.name} back="/flows/new" />
      <KDoc>
        <KDocHeader title={view.template.name} back={["/flows/new", "New flow"]} meta={view.template.promise} same />
        {view.problem !== null && <KNotice>{view.problem}</KNotice>}
        {view.said !== null && <KInfoLine>{view.said}</KInfoLine>}
        {(view.steps.length > 0 || view.needsWords !== "") && (
          <section className="k-sec" aria-label="Steps">
            {view.steps.length > 0 && <StepStrip steps={view.steps} />}
            {view.needsWords !== "" && <KNote>{view.needsWords}</KNote>}
          </section>
        )}
        {view.tools.length > 0 && (
          <section className="k-sec" aria-label="Tools">
            <h3>Tools</h3>
            <div>
              {view.tools.map(tool => (
                <div key={tool.id} className="fl-tool" data-tool={tool.id} data-state={String(tool.state)}>
                  <p className="fl-tool-h">
                    <BrandMark name={tool.id.replace(/-desktop$/, "")} label={tool.label} connected={tool.state === "connected"} />{" "}
                    {tool.label}{" "}
                    {tool.state !== null && <KChip word={toolStateLabel[tool.state]} tone={tool.state === "connected" ? "done" : ""} dot={tool.state === "connected"} />}
                  </p>
                  {tool.state !== "connected" && tool.state !== "taken" && view.canAct && (
                    <PostForm action="/settings/tools/connect">
                      <input type="hidden" name="repo" value={view.repo} />
                      <input type="hidden" name="shown" value={view.repo} />
                      <input type="hidden" name="template" value={view.template.id} />
                      <KNote>{tool.id === "figma-desktop" ? "Open the Figma desktop app and turn on its Dev Mode MCP server in Preferences." : `You sign in on ${tool.label}, then come back here.`}</KNote>
                      <ConnectToolStepUp />
                      <KActs><KButton type="submit" name="service" value={tool.id} label={`Connect ${tool.label}`} /></KActs>
                    </PostForm>
                  )}
                </div>
              ))}
            </div>
          </section>
        )}
        <PostForm action={`/flows/new/${view.template.id}`} data-gallery-use="" id="fl-use-form">
          <input type="hidden" name="previewed" value={view.preview?.digest ?? ""} />
          {view.projects.length > 1 ? (
            <KField label="Project">
              {({ id }) => <KSelect id={id} name="repo" defaultValue={view.repo} wide items={view.projects.map(p => [p.path, p.name] as const)} />}
            </KField>
          ) : <input type="hidden" name="repo" value={view.repo} />}
          {view.template.asks.map(ask => (
            <KField key={ask.key} label={ask.label} {...(ask.hint !== undefined ? { hint: ask.hint } : {})}>
              {({ id }) => ask.key === "outdated" ? (
                <KSelect id={id} name="outdated" defaultValue={ask.value} wide items={OUTDATED_OPTIONS} />
              ) : (
                <KInput
                  id={id}
                  name={ask.key}
                  defaultValue={ask.value}
                  required
                  maxLength={ask.key === "command" ? 500 : ask.key === "team" ? 12 : 100}
                  spellCheck={ask.key === "command" || ask.key === "team" ? false : undefined}
                  autoCapitalize={ask.key === "command" ? "off" : ask.key === "team" ? "characters" : undefined}
                />
              )}
            </KField>
          ))}
          <KField label="Name">
            {({ id }) => <KInput id={id} name="name" defaultValue={view.name} maxLength={80} />}
          </KField>
          {view.sendResult.show && (
            <label className="fl-check">
              <input type="checkbox" name={view.sendResult.key} value="yes" defaultChecked={view.sendResult.checked} data-send-result="" />
              <span>{view.sendResult.title}<span className="k-note">When a card finishes, what was done comes to you in your chat apps.</span></span>
            </label>
          )}
          {view.preview !== null && (
            <section className="k-sec fl-will" aria-labelledby="fl-will">
              <h3 id="fl-will">What it will do</h3>
              <ul>{view.preview.does.map((d, i) => <li key={i}>{d}</li>)}</ul>
              <p className="fl-never">{view.preview.never}</p>
              {missing.filter(t => t.zones.length > 0).map(t => (
                <p key={t.id} className="k-note" data-needs-tool={t.id}>
                  {t.zones.map(z => `“${z}”`).join(" and ")} need{t.zones.length === 1 ? "s" : ""} {t.label}, which isn't connected.
                </p>
              ))}
              {view.tools.filter(t => t.state === "taken" && t.zones.length > 0).map(t => (
                <p key={t.id} className="k-note" data-tool-taken={t.id}>
                  {t.zones.map(z => `“${z}”`).join(" and ")} use{t.zones.length === 1 ? "s" : ""} {t.label}, added another way.
                </p>
              ))}
              {view.preview.startsFrom.length === 0 ? <KNote>Cards start when you add them.</KNote> : view.preview.startsFrom.map((s, i) => <KNote key={i}>Starts from: {s}</KNote>)}
              <KDisclose summary="Every step">
                <ol>{view.preview.steps.map((s, i) => <li key={i}>{s.replace(/^\d+\.\s/, "")}</li>)}</ol>
              </KDisclose>
            </section>
          )}
          {view.preview !== null && view.preview.anyone && (
            <ReauthProof kind="step-up" field="password">
              <KField label="Your password" hint="It brings in items from anyone.">
                {({ id }) => <KInput id={id} name="password" type="password" autoComplete="current-password" />}
              </KField>
            </ReauthProof>
          )}
          <KActs>
            {creates && <KButton variant={missing.length > 0 ? "outline" : "primary"} type="submit" docked name="intent" value="create" label="Create flow" {...(missing.length > 0 ? { "data-without-tools": "" } : {})} />}
            <KButton variant={creates ? "outline" : "primary"} type="submit" name="intent" value="preview" label={creates ? "Update preview" : "Preview"} />
          </KActs>
          {creates && <KNote>{view.preview!.anyone ? "Creating it asks for your password: it brings in items from anyone." : "Creating it needs no password."}</KNote>}
        </PostForm>
      </KDoc>
      <KDock><KButton variant="primary" type="submit" form="fl-use-form" name="intent" value={creates ? "create" : "preview"} label={creates ? "Create flow" : "Preview"} /></KDock>
    </div>
  );
}

export function KitView({ view }: { view: BrowserKitView }) {
  return (
    <div className="fl-kit" data-kit-page="" data-kit={view.kit.id}>
      <KPhoneHeader title={view.kit.name} back={view.backHref} />
      <KDoc>
        <KDocHeader title={view.kit.name} back={[view.backHref, "New flow"]} meta={view.kit.promise} same />
        {view.problem !== null && <KNotice>{view.problem}</KNotice>}
        {view.said !== null && <KInfoLine>{view.said}</KInfoLine>}
        <KFacts
          rows={[
            ["Project", view.projectName],
            ["Agent", view.kit.agentDesc],
            ["Flow", view.kit.flowName],
            ...(view.kit.toolsWords === null ? [] : [["Works with", view.kit.toolsWords] as const]),
          ]}
        />
        {!view.installed && <KNote>Nothing goes out without you approving it.</KNote>}
        {!view.installed && view.canSetUp && (
          <PostForm action={`/kits/${view.kit.id}/setup`} id="fl-kit-setup">
            <input type="hidden" name="repo" value={view.repo} />
            <KActs><KButton variant="primary" type="submit" docked label={`Set up ${view.kit.name}`} /></KActs>
          </PostForm>
        )}
        {view.steps.length > 0 && (
          <section className="k-sec" aria-labelledby="fl-kit-next">
            <h3 id="fl-kit-next">Next steps</h3>
            <ol className="fl-kit-steps">
              {view.steps.map(step => (
                <li key={step.id} data-step={step.id} data-done={String(step.done)}>
                  {step.done ? <KIcon name="check" small /> : <span className="fl-kit-ring" aria-hidden="true" />}
                  <span className="fl-kit-said">{step.said}</span>
                  {step.done ? (step.href !== null && <KLinkButton sm href={step.href} label="Open" />)
                    : (step.action === "sample" || step.action === "github") ? (
                      view.canSetUp && (
                        <PostForm action={`/kits/${view.kit.id}/${step.action}`}>
                          <input type="hidden" name="repo" value={view.repo} />
                          {step.action === "github" && (
                            <ReauthProof kind="step-up" field="password">
                              <KInput name="password" type="password" autoComplete="current-password" aria-label="Your password" placeholder="Your password" />
                            </ReauthProof>
                          )}
                          <KButton sm type="submit" label={step.action === "sample" ? "Try it" : "Bring them in"} />
                        </PostForm>
                      )
                    ) : step.href !== null && <KLinkButton sm href={step.href} label={step.action === "connect" ? "Connect" : "Set up"} />}
                </li>
              ))}
            </ol>
          </section>
        )}
      </KDoc>
      {!view.installed && view.canSetUp && <KDock><KButton variant="primary" type="submit" form="fl-kit-setup" label={`Set up ${view.kit.name}`} /></KDock>}
    </div>
  );
}

export function SubagentsListView({ view }: { view: BrowserSubagentsListView }) {
  return (
    <div className="subagents" data-kit-page="">
      <KPageHeader title="Subagents" back="/settings/lead" right={<KLinkButton sm variant="ghost" href="/settings/lead" label="Lead" />} />
      {view.problem !== null && <KNotice>{view.problem}</KNotice>}
      {view.said !== null && <KInfoLine>{view.said}</KInfoLine>}
      <KNote>Your lead's helpers. Each works within rules you write and asks you when they say to. The quickest start is a <a className="k-link" href="/flows/new?group=kits">starter kit</a>.</KNote>
      {view.mates.length === 0 ? <KNote>No subagents yet.</KNote> : view.mates.map(m => (
        <article key={m.id} className="card" data-subagent={m.handle}>
          <div className="flow-row">
            <h2><a href={`/settings/lead/subagents/${m.id}`}>{m.label}</a></h2>
            <span className="flow-counts">
              {m.projectName} · {m.state === "active" ? "Working" : "Paused"} · {m.today} today
              {m.openQuestions > 0 ? ` · ${m.openQuestions} question${m.openQuestions === 1 ? "" : "s"} for you` : ""}
            </span>
          </div>
        </article>
      ))}
      {view.canCreate && view.projects.length > 0 && (
        <details className="card" id="add" open={view.mates.length === 0 || view.adding || undefined}>
          <summary>Add subagent</summary>
          <PostForm action="/settings/lead/subagents/new" data-new-subagent="">
            <KField label="Start from">
              {({ id }) => (
                <KSelect
                  id={id}
                  name="template"
                  wide
                  items={[...view.templates.map(t => [t.id, `${t.label}: ${t.about}`] as const), ["blank", "Blank: write its soul file yourself"] as const]}
                />
              )}
            </KField>
            <KField label="Name">
              {({ id }) => <KInput id={id} name="name" maxLength={40} placeholder="keep the template's name" />}
            </KField>
            <ProjectField projects={view.projects} current={view.projects[0]?.path ?? null} id="subagent-repo" />
            <KActs><KButton type="submit" label="Add subagent" /></KActs>
          </PostForm>
        </details>
      )}
    </div>
  );
}

export function SubagentDetailView({ view }: { view: BrowserSubagentDetailView }) {
  const { mate } = view;
  const backupProblem = view.problem?.includes("Codex backup") === true;
  const backupPasswordProblem = backupProblem && view.problem?.startsWith("Enter your Toolroll password") === true;
  const [toolUses, setToolUses] = useState<Record<string, string>>(() => {
    const out: Record<string, string> = {};
    for (const g of view.tools.grants) for (const a of g.actions) out[`${g.tool}:${a.name}`] = a.use;
    return out;
  });

  const renderLines = (text: string) => text.split("\n").map((line, i) => <span key={i}>{i > 0 && <br />}{line}</span>);

  return (
    <div className="subagent-detail" data-kit-page="">
      <KPageHeader title={mate.label} back="/settings/lead/subagents" right={<KLinkButton sm variant="ghost" href="/settings/lead" label="Lead" />} />
      {view.problem !== null && !backupProblem && <KNotice>{view.problem}</KNotice>}
      {view.said !== null && <KInfoLine>{view.said}</KInfoLine>}
      <KNote>{mate.projectName} · {mate.state === "active" ? "Working" : "Paused: its decisions go to people"} · reports to {mate.manager}</KNote>

      {view.canManage && (
        <div className="subagent-actions">
          <PostForm action={`/settings/lead/subagents/${mate.id}/state`}>
            <input type="hidden" name="state" value={mate.state === "active" ? "paused" : "active"} />
            <KButton variant={mate.state === "active" ? "outline" : "primary"} type="submit" label={mate.state === "active" ? `Pause ${mate.name}` : `Resume ${mate.name}`} />
          </PostForm>
          <PostForm action={`/settings/lead/subagents/${mate.id}/summary`}>
            <KButton type="submit" label="Send today's summary" />
          </PostForm>
        </div>
      )}

      {view.questions.length > 0 && (
        <section>
          <h2>Questions</h2>
          {view.questions.map(q => (
            <article key={q.id} className="card subagent-question" data-question={q.id} {...(q.isSuggestion ? { "data-suggestion": "" } : {})}>
              <p className="meta">
                {!q.isSuggestion ? (q.card === null ? "About a card" : <>About <a href={`/flows/${q.card.flowId}?card=${q.card.cardId}`}>{q.card.title}</a></>) : "Suggests a rule change"}
                {" · "}<time dateTime={q.createdAt} title={whenTitle(q.createdAt)}>{threadWhen(q.createdAt)}</time>
                {!q.mine && ` · for ${q.askedOf}`}
              </p>
              <p><strong>{q.question}</strong></p>
              {q.mine && (
                <>
                  <div className="question-options">
                    {q.options.map(opt => (
                      <PostForm key={opt.id} action={`/settings/lead/subagents/questions/${q.id}/answer`}>
                        <input type="hidden" name="choice" value={opt.id} />
                        {q.isSuggestion && opt.id === "accept" && (
                          <ReauthProof kind="step-up" field="password"><input type="password" name="password" autoComplete="current-password" aria-label="Your password" placeholder="Your password" /></ReauthProof>
                        )}
                        <KButton type="submit" label={opt.label} />
                      </PostForm>
                    ))}
                  </div>
                  <PostForm action={`/settings/lead/subagents/questions/${q.id}/answer`} className="question-reply">
                    <KField label="Or answer in your words">
                      {({ id }) => <KTextarea id={id} name="text" rows={2} maxLength={2000} />}
                    </KField>
                    <KButton type="submit" label="Answer" />
                  </PostForm>
                </>
              )}
            </article>
          ))}
        </section>
      )}

      <section className="card">
        <h2>Today</h2>
        <p className="subagent-summary">{renderLines(view.todaySummary)}</p>
      </section>

      <details className="card subagent-week" id="week" open>
        <summary>This week</summary>
        <p className="subagent-week-said">{renderLines(view.week.summary)}</p>
        {view.week.overrides.length > 0 && (
          <>
            <h3>What you overrode</h3>
            <ul className="subagent-overrides">
              {view.week.overrides.map((o, i) => (
                <li key={i}>{o.said}{o.href !== null && <> · <a href={o.href}>open</a></>} <span className="meta"><time dateTime={o.at} title={whenTitle(o.at)}>{threadWhen(o.at)}</time></span></li>
              ))}
            </ul>
          </>
        )}
        {view.week.undoable.length > 0 && (
          <>
            <h3>Undo</h3>
            <ul className="subagent-undo">
              {view.week.undoable.map(u => (
                <li key={u.call} data-undo={u.call}>
                  <span>{u.words}</span>{" "}
                  <span className="meta"><time dateTime={u.at} title={whenTitle(u.at)}>{threadWhen(u.at)}</time>{u.href !== null && <> · <a href={u.href}>open</a></>}</span>
                  {view.canManage && (
                    <PostForm action={`/settings/lead/subagents/${mate.id}/week`}>
                      <input type="hidden" name="id" value={String(u.call)} />
                      <KButton sm type="submit" name="op" value="undo" label={`Undo with ${u.undo}`} />
                    </PostForm>
                  )}
                </li>
              ))}
            </ul>
          </>
        )}
        {view.canManage && (
          <PostForm action={`/settings/lead/subagents/${mate.id}/week`}>
            <KButton sm type="submit" name="op" value="send" label="Send the week's report" />
          </PostForm>
        )}
      </details>

      <section className="card">
        <h2>Works on</h2>
        {view.zones.length === 0 ? (
          <p className="meta">Not on any zone yet. In a flow, choose {mate.name} under “Who decides” on a “Person decides” zone, or add a “Subagent handles it” zone.</p>
        ) : (
          <ul>{view.zones.map((z, i) => <li key={i}><a href={`/flows/${z.flowId}`}>{z.flowName}</a> · {z.kind === "decides" ? "decides" : "handles"} {z.title}</li>)}</ul>
        )}
      </section>

      {(view.tools.grants.length > 0 || (view.canManage && (view.tools.ungranted.length > 0 || view.tools.grants.length === 0))) && (
        <section className="card subagent-tools" id="tools">
          <h2>Tools</h2>
          {view.tools.grants.length === 0 && <p className="meta">{mate.name} doesn't use any tools yet. Reading starts as “Do it”; everything else asks you first.</p>}
          {view.tools.grants.map(grant => (
            <div key={grant.tool} className="tool-grant" data-tool-grant={grant.tool}>
              <h3>{grant.tool}</h3>
              {grant.gone && <p className="problem">This project doesn't have {grant.tool} any more, so {mate.name} can't use it.</p>}
              {!view.canManage ? (
                <ul>
                  {grant.actions.map(a => (
                    <li key={a.name} className="tool-rule">
                      <span><strong>{a.name}</strong> · {a.words}</span>
                      {a.about !== "" && <span className="meta">{a.about}</span>}
                    </li>
                  ))}
                </ul>
              ) : (
                <PostForm action={`/settings/lead/subagents/${mate.id}/tools`}>
                  <input type="hidden" name="tool" value={grant.tool} />
                  {grant.actions.map(a => {
                    const useVal = toolUses[`${grant.tool}:${a.name}`] ?? a.use;
                    const fid = `use-${grant.tool}-${a.name}`.replace(/[^A-Za-z0-9_-]/g, "-");
                    return (
                      <div key={a.name} className="tool-rule" data-tool-action={a.name}>
                        <label htmlFor={fid}><strong>{a.name}</strong>{a.about !== "" && <span className="meta">{a.about}</span>}</label>
                        <select id={fid} name={`use.${a.name}`} value={useVal} onChange={e => setToolUses(prev => ({ ...prev, [`${grant.tool}:${a.name}`]: e.target.value }))}>
                          {SUBAGENT_TOOL_USES.filter(([v]) => v !== "limit" || a.numbers.length > 0).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                        </select>
                        {a.numbers.length > 0 && useVal === "limit" && (
                          <span className="tool-limit" style={{ display: "flex" }}>
                            Ask first when{" "}
                            <select name={`field.${a.name}`} aria-label="The number the limit is on" defaultValue={a.limitField ?? a.numbers[0]}>
                              {a.numbers.map(n => <option key={n} value={n}>{n}</option>)}
                            </select>
                            {" "}is over{" "}
                            <input type="number" name={`over.${a.name}`} min="0" step="any" defaultValue={a.limitOver} aria-label="The limit" />
                          </span>
                        )}
                      </div>
                    );
                  })}
                  {grant.hasUndo && (
                    <details className="tool-undo" open={grant.actions.some(a => a.undo !== "") || undefined}>
                      <summary>Undo</summary>
                      <p className="meta">When an action has an opposite, a person can press Undo on its receipts: the opposite is called with the same input.</p>
                      {grant.actions.filter(a => !a.readOnly).map(a => (
                        <label key={a.name} className="tool-undo-row">
                          {a.name} is undone by
                          <select name={`undo.${a.name}`} defaultValue={a.undo}>
                            <option value="">nothing</option>
                            {grant.actions.filter(o => o.name !== a.name).map(o => <option key={o.name} value={o.name}>{o.name}</option>)}
                          </select>
                        </label>
                      ))}
                    </details>
                  )}
                  <ReauthProof kind="step-up" field="password">
                    <label>Your password <span className="meta">only to let it do more on its own</span><input type="password" name="password" autoComplete="current-password" /></label>
                  </ReauthProof>
                  <div className="tool-buttons">
                    <KButton type="submit" name="op" value="rules" label="Save rules" />
                    <KButton type="submit" name="op" value="revoke" variant="outline" label={`Stop using ${grant.tool}`} />
                  </div>
                </PostForm>
              )}
            </div>
          ))}
          {view.canManage && (view.tools.grants.length === 0 && view.tools.ungranted.length === 0 ? (
            <p className="meta">This project has no tools yet. <a href={view.tools.toolsPageHref}>Add one</a>, then let {mate.name} use it here.</p>
          ) : view.tools.ungranted.length > 0 && (
            <PostForm action={`/settings/lead/subagents/${mate.id}/tools`} className="tool-add">
              <input type="hidden" name="op" value="grant" />
              <label>
                Let {mate.name} use
                <select name="tool">
                  {view.tools.ungranted.map(t => <option key={t.name} value={t.name}>{t.name}{t.about === "" ? "" : ` — ${t.about}`}</option>)}
                </select>
              </label>
              <ReauthProof kind="step-up" field="password"><label>Your password<input type="password" name="password" autoComplete="current-password" /></label></ReauthProof>
              <KButton type="submit" label="Add tool" />
            </PostForm>
          ))}
        </section>
      )}

      <section className="card subagent-desk" id="desk">
        <h2>Desk and routines</h2>
        <p className="meta">
          Message {mate.name} by name in your chat app, like “@{mate.handle} where's order 1042?”. It lands on{" "}
          {view.desk.deskFlowId === null ? "its desk" : <a href={`/flows/${view.desk.deskFlowId}`}>{mate.name}'s desk</a>}, and the answer comes back to you.
        </p>
        {view.desk.routines.length > 0 && (
          <ul className="subagent-routines">
            {view.desk.routines.map(r => (
              <li key={r.id} data-routine={r.id}>
                <span><strong>{r.scheduleWords}</strong> · {r.text}</span>
                <span className="meta">
                  {r.state === "paused" ? "Paused" : r.nextAt === null ? "" : <>Next <time dateTime={r.nextAt}>{threadWhen(r.nextAt)}</time></>}
                  {r.lastAt !== null && <> · last <time dateTime={r.lastAt}>{threadWhen(r.lastAt)}</time>{r.lastOutcome === null ? "" : `: ${r.lastOutcome}`}</>}
                </span>
                {view.canManage && (
                  <PostForm action={`/settings/lead/subagents/${mate.id}/routines`} className="routine-buttons">
                    <input type="hidden" name="id" value={String(r.id)} />
                    <KButton sm type="submit" name="op" value="run" label="Run now" />
                    <KButton sm type="submit" name="op" value="remove" label="Remove" />
                  </PostForm>
                )}
              </li>
            ))}
          </ul>
        )}
        {view.canManage && (
          <>
            <PostForm action={`/settings/lead/subagents/${mate.id}/routines`} className="routine-add">
              <input type="hidden" name="op" value="add" />
              <label>When<input type="text" name="schedule" maxLength={80} placeholder="weekdays 09:00" required /></label>
              <label>What to do<input type="text" name="text" maxLength={200} placeholder="Look up yesterday's refunds and tell me the total." required /></label>
              <KButton type="submit" label="Add routine" />
            </PostForm>
            <p className="meta">A routine puts a card on its desk on that schedule (“weekdays 09:00”, “daily 17:00”, “monday 09:00”, “every 2 hours”; times are this computer's, {view.localZone}, unless you name one); the answer goes to {mate.manager}.</p>
          </>
        )}
      </section>

      <section className="card subagent-memory" id="memory">
        <h2>Memory</h2>
        {view.canManage && (
          <PostForm action={`/settings/lead/subagents/${mate.id}/note`} className="memory-tell">
            <label className="k-sr" htmlFor="subagent-note">Tell {mate.name} something</label>
            <KTextarea id="subagent-note" name="note" rows={2} maxLength={view.memory.maxChars} placeholder="For example: this week, offer free shipping instead of a refund when you can." />
            <KButton type="submit" label={`Tell ${mate.name}`} />
          </PostForm>
        )}
        {(view.memory.items.length > 8 || (view.memory.query ?? "") !== "") && (
          <form method="get" action={`/settings/lead/subagents/${mate.id}#memory`} className="memory-search" role="search">
            <label className="k-sr" htmlFor="memory-q">Search what {mate.name} remembers</label>
            <KInput id="memory-q" type="search" name="q" defaultValue={view.memory.query ?? ""} placeholder={`Search what ${mate.name} remembers`} />
            <KButton type="submit" label="Search" />
          </form>
        )}
        {view.memory.items.length === 0 ? (
          <p className="meta">{(view.memory.query ?? "") !== "" ? `Nothing ${mate.name} remembers matches that.` : `Nothing yet. What you tell ${mate.name} is kept here, and it keeps short facts from the cards it works.`}</p>
        ) : (
          <ul className="subagent-memories">
            {view.memory.items.map(m => (
              <li key={m.id} data-memory={m.id} data-source={m.source}>
                <span>{m.text}</span>{" "}
                <span className="meta">
                  {m.source === "person" ? `${m.createdBy} told it` : m.card === null ? "it kept this" : <>it kept this from <a href={`/flows/${m.card.flowId}?card=${m.card.id}`}>{m.card.title.slice(0, 60)}</a></>}
                  {" · "}<time dateTime={m.updatedAt}>{threadWhen(m.updatedAt)}</time>
                </span>
                {view.canManage && (
                  <details className="memory-edit">
                    <summary>Edit</summary>
                    <PostForm action={`/settings/lead/subagents/${mate.id}/memory`}>
                      <input type="hidden" name="id" value={String(m.id)} />
                      <label className="k-sr" htmlFor={`memory-${m.id}`}>Memory</label>
                      <KTextarea id={`memory-${m.id}`} name="text" rows={2} maxLength={view.memory.maxChars} defaultValue={m.text} />
                      <div className="memory-buttons">
                        <KButton sm type="submit" name="op" value="edit" label="Save" />
                        <KButton sm type="submit" name="op" value="forget" label="Forget" />
                      </div>
                    </PostForm>
                  </details>
                )}
              </li>
            ))}
          </ul>
        )}
        {view.memory.query === null && view.memory.olderCount > 0 && (
          <p className="meta">{view.memory.olderCount} older {view.memory.olderCount === 1 ? "memory" : "memories"}: search to find them.</p>
        )}
      </section>

      <details className="card" open={view.canManage || undefined}>
        <summary>Soul file</summary>
        <p className="meta">
          Who {mate.name} is and its rules, read every turn. Version {mate.version}
          {view.latestVersion !== null && <> · saved by {view.latestVersion.savedBy}, <time dateTime={view.latestVersion.savedAt}>{threadWhen(view.latestVersion.savedAt)}</time></>}
          {" · "}<a href={`/settings/lead/subagents/${mate.id}/soul.md`} download>Download</a>
        </p>
        {view.canManage ? (
          <PostForm action={`/settings/lead/subagents/${mate.id}/soul`} data-soul-form="">
            <label className="k-sr" htmlFor="subagent-soul">Soul file</label>
            <textarea id="subagent-soul" name="soul" rows={24} className="k-mono" maxLength={12000} spellCheck={false} defaultValue={view.soulDraft ?? mate.soul} />
            <KButton type="submit" label="Save" />
          </PostForm>
        ) : <pre className="k-mono">{mate.soul}</pre>}
      </details>

      <details className="card">
        <summary>What {mate.name} did</summary>
        {view.events.length === 0 ? <p className="meta">Nothing yet.</p> : (
          <ul className="subagent-activity">
            {view.events.map((e, i) => (
              <li key={i} data-event={e.kind}>
                {e.said}{e.cardHref !== null && <> · <a href={e.cardHref}>open</a></>}{" "}
                <span className="meta"><time dateTime={e.at}>{threadWhen(e.at)}</time></span>
              </li>
            ))}
          </ul>
        )}
      </details>

      {view.canManage && (
        <details className="card" open={backupProblem || undefined}>
          <summary>Settings</summary>
          <PostForm action={`/settings/lead/subagents/${mate.id}/settings`}>
            <label>Model
              <select name="model" defaultValue={mate.model}>
                {view.models.map(m => <option key={m} value={m}>{m === "default" ? "The lead chat's model" : m[0]!.toUpperCase() + m.slice(1)}</option>)}
              </select>
            </label>
            <label>Turns a day, at most<input type="number" name="dailyTurns" min={1} max={2000} defaultValue={mate.dailyTurns} /></label>
            <label>Reports to
              <select name="manager" defaultValue={mate.manager}>
                {view.approvers.map(a => <option key={a} value={a}>{a}</option>)}
              </select>
            </label>
            <input type="hidden" name="backupPresent" value="1" />
            <details className="k-disclose" id="backup" open={backupProblem || mate.codexBackupModel !== null || undefined}>
              <summary>Codex backup · {mate.codexBackupModel === null ? "Off" : "On"}</summary>
              <p className="meta">When Claude hits its limit or isn't installed, send this teammate's card, memory and tool results to Codex through your ChatGPT sign-in. Tool approvals stay the same.</p>
              <KField label="Codex model" hint="Leave blank to turn off. Each Claude or Codex attempt counts toward the daily limit." error={backupProblem && !backupPasswordProblem ? view.problem : null}>
                {({ id }) => <KInput id={id} name="codexBackupModel" defaultValue={view.backupDraft ?? mate.codexBackupModel ?? ""} autoComplete="off" spellCheck={false} />}
              </KField>
              <ReauthProof kind="step-up" field="password">
                <KField label="Password to enable or change backup" error={backupPasswordProblem ? view.problem : null}>
                  {({ id }) => <KInput id={id} name="password" type="password" autoComplete="current-password" />}
                </KField>
              </ReauthProof>
            </details>
            <KButton type="submit" label="Save settings" />
          </PostForm>
          <PostForm action={`/settings/lead/subagents/${mate.id}/state`} className="danger-zone mt-3">
            <input type="hidden" name="state" value="removed" />
            <KButton variant="danger" type="submit" label={`Remove ${mate.name} from the team`} />
          </PostForm>
        </details>
      )}
    </div>
  );
}

export function RecipeRunView({ view }: { view: BrowserRecipeRunView }) {
  const { recipe } = view;
  return (
    <div data-kit-page="">
      <a className="meta" href="/recipes">← Your recipes</a>
      <div className="recipe-heading">
        <p className="recipe-kicker">{view.saved ? "Recipe saved · ready when you are" : "Use a recipe"}</p>
        <h1>{recipe.name}</h1>
        <p className="hint">{recipe.description || "Your saved instructions, ready to use again."}</p>
      </div>
      {view.problem !== null && <p role="alert" className="card recipe-error">{view.problem}</p>}
      <PostForm action="/recipes/prepare" className="recipe-run card">
        <input type="hidden" name="projectRevision" value={String(view.projectRevision)} />
        <input type="hidden" name="repo" value={view.repo} />
        <input type="hidden" name="recipe" value={recipe.id} />
        <input type="hidden" name="recipeRevision" value={String(recipe.revision)} />
        <h2>{view.inputs.length > 0 ? "What changes this time?" : "Ready to go"}</h2>
        {view.inputs.map(inp => (
          <label key={inp.key}>{inp.label}<textarea name={`answer-${inp.key}`} rows={2} maxLength={500} required defaultValue={inp.value} /></label>
        ))}
        {view.inputs.length === 0 && <p>No setup to repeat. Preview the saved scope and create the work.</p>}
        <p className="meta">{recipe.schedule === null ? "Creates one task each time you use this recipe." : "Creates a new schedule with these answers fixed for every firing. Manage an existing schedule from Routines."}</p>
        <KButton type="submit" variant="primary" label="Preview this run →" />
        <p className="meta">Previewing starts no agents. Existing project approvals apply when you create work.</p>
      </PostForm>
      <details className="card">
        <summary>Saved instructions and boundaries</summary>
        <p className="recap">{recipe.goal}</p>
        <p className="recap">Leave alone: {recipe.outOfScope ?? "No additional exclusions."}</p>
        <p>Allowed paths: {recipe.touches.length > 0 ? recipe.touches.join(", ") : "This project"}</p>
        <ul>{recipe.acceptanceStatements.map((s, i) => <li key={i}>{s}</li>)}</ul>
        <a href={`/recipes/start?recipe=${recipe.id}&revision=${recipe.revision}`}>Edit a copy of this recipe →</a>
      </details>
    </div>
  );
}

export function RecipeEditorView({ view }: { view: BrowserRecipeEditorView }) {
  const { initial } = view;
  const [goal, setGoal] = useState(initial.goal);
  const [cadence, setCadence] = useState<"once" | "repeat">(initial.cadence);
  const [repeat, setRepeat] = useState<"daily" | "weekly" | "custom">(initial.repeat);
  const [criteria, setCriteria] = useState(initial.criteria);
  const [questions, setQuestions] = useState(initial.questions);
  const goalRef = useRef<HTMLTextAreaElement>(null);

  const insertPlaceholder = (key: string) => {
    if (!/^[a-z][a-z0-9_]{0,31}$/.test(key)) return;
    const node = goalRef.current;
    const start = node?.selectionStart ?? goal.length;
    const end = node?.selectionEnd ?? goal.length;
    setGoal(`${goal.slice(0, start)} {{${key}}} ${goal.slice(end)}`);
    node?.focus();
  };

  return (
    <div data-kit-page="">
      <a href="/recipes" className="meta">← All recipes</a>
      <div className="recipe-heading">
        <p className="recipe-kicker">{view.creator ? "1 · Describe → 2 · Preview → 3 · Save" : "1 · Choose → 2 · Customize → 3 · Preview"}</p>
        <h1>{view.creator ? "Create a reusable recipe" : "Make this workflow yours"}</h1>
        <p className="hint">{view.projectName} · Choose the outcome, boundaries, and proof you want back.</p>
      </div>
      {view.problem !== null && <p role="alert" className="card recipe-error">{view.problem}</p>}
      <PostForm action="/recipes/preview" className="recipe-editor">
        <input type="hidden" name="projectRevision" value={String(view.projectRevision)} />
        <input type="hidden" name="repo" value={view.repo} />
        <input type="hidden" name="source" value={view.source} />
        <input type="hidden" name="sourceRevision" value={String(view.sourceRevision)} />
        <input type="hidden" name="sourceFormat" value={view.sourceFormat} />
        <section className="card">
          <h2>The outcome</h2>
          <label>{view.creator ? "Recipe name" : "Workflow name"}<input type="text" name="name" defaultValue={initial.name} maxLength={200} required /></label>
          <label>Short description<input type="text" name="description" defaultValue={initial.description} maxLength={400} /></label>
          <label>What should the agent do?<textarea ref={goalRef} name="goal" rows={5} maxLength={view.maxTextChars} required value={goal} onChange={e => setGoal(e.target.value)} /></label>
          <label>What should it leave alone?<textarea name="not" rows={3} maxLength={view.maxTextChars} defaultValue={initial.not} /></label>
          <label>Allowed files or folders <span className="meta">optional; one per line</span><textarea name="touches" rows={2} placeholder={"src/\ntests/"} defaultValue={initial.touches} /></label>
          <p className="meta">Blank allows work across this project. Add paths to keep the workflow focused.</p>
        </section>

        <details className="card" open={questions.some(q => q.key !== "" || q.label !== "") || undefined}>
          <summary>Ask something each time <span className="meta">optional</span></summary>
          <p className="hint">For example: “Test {"{{module}}"} and cover {"{{scenario}}"}.” Add a question for each placeholder. People answer these when they use the recipe; the saved instructions stay the same.</p>
          <p className="meta">Use answers in the name, instructions, exclusions, or success checks. Keep allowed paths and check commands fixed. Don’t ask for passwords or keys.</p>
          <div data-recipe-questions="">
            {questions.map((q, i) => (
              <fieldset key={i} className="recipe-question">
                <legend>Question {i + 1}</legend>
                <div className="recipe-options">
                  <label>Short key<input type="text" name={`input-${i}-key`} value={q.key} maxLength={32} placeholder="module" pattern="[a-z][a-z0-9_]{0,31}"
                    onChange={e => { const v = e.target.value; setQuestions(prev => prev.map((x, j) => j === i ? { ...x, key: v } : x)); }} /></label>
                  <label>What should we ask?<input type="text" name={`input-${i}-label`} value={q.label} maxLength={80} placeholder="Which module should we work on?"
                    onChange={e => { const v = e.target.value; setQuestions(prev => prev.map((x, j) => j === i ? { ...x, label: v } : x)); }} /></label>
                </div>
                <label>Default answer <span className="meta">optional</span><input type="text" name={`input-${i}-default`} defaultValue={q.defaultValue} maxLength={500} /></label>
                <p className="meta">Use <code data-question-token="">{`{{${q.key || "module"}}}`}</code> in your instructions or a success check. Clear this row and its placeholders to remove the question.</p>
                <KButton sm label="Insert into instructions" onClick={() => insertPlaceholder(q.key)} />
              </fieldset>
            ))}
          </div>
          {questions.length < view.maxQuestions && (
            <KButton sm label="Add a question" onClick={() => setQuestions(prev => [...prev, { key: "", label: "", defaultValue: "" }])} />
          )}
        </details>

        <section className="card">
          <h2>What does success look like?</h2>
          <p className="hint">Give each outcome the evidence you want to see. The workflow checks these before calling the work done.</p>
          <div data-recipe-criteria="">
            {criteria.map((c, i) => (
              <fieldset key={c.id} className="recipe-criterion">
                <legend>{i === 0 ? "Success check 1" : `Success check ${i + 1} (optional)`}</legend>
                <input type="hidden" name={`criterion-${i}-id`} value={c.id} />
                <label>What should be true?<textarea name={`criterion-${i}-statement`} rows={2} maxLength={300} defaultValue={c.statement} /></label>
                <div className="recipe-evidence">
                  {EVIDENCE_KINDS.map(([id, label]) => (
                    <label key={id}><input type="checkbox" name={`criterion-${i}-evidence`} value={id} defaultChecked={c.evidence.includes(id)} />{label}</label>
                  ))}
                </div>
                <label>How to check it <span className="meta">optional; command or review instructions</span><input type="text" name={`criterion-${i}-how`} defaultValue={c.how} maxLength={500} /></label>
              </fieldset>
            ))}
          </div>
          {criteria.length < view.maxCriteria && (
            <KButton sm label="Add another success check" onClick={() => setCriteria(prev => [...prev, { id: `c${prev.length + 1}`, statement: "", evidence: ["check"], how: "" }])} />
          )}
        </section>

        <section className="card">
          <h2>How it should run</h2>
          <div className="recipe-options">
            <label>Result
              <select name="deliverable" defaultValue={initial.deliverable}>
                <option value="branch">Code change with evidence</option>
                <option value="report">Report without code changes</option>
              </select>
            </label>
            <label>Planning
              <select name="planning" defaultValue={initial.planning}>
                <option value="auto">Plan when helpful</option>
                <option value="required">Always plan first</option>
                <option value="skip">Use this scope directly</option>
              </select>
            </label>
          </div>
          <p className="meta">Report work investigates directly. Repeating work files the same scope each time; plan-first workflows run once.</p>
          <label>Frequency
            <select name="cadence" data-recipe-cadence="" value={cadence} onChange={e => setCadence(e.target.value === "repeat" ? "repeat" : "once")}>
              <option value="once">Run once</option>
              <option value="repeat">Repeat on a schedule</option>
            </select>
          </label>
          <div data-recipe-recurring="" hidden={cadence !== "repeat"}>
            <fieldset data-schedule-editor="">
              <legend>When to run</legend>
              <label>Repeat
                <select name="repeat" value={repeat} onChange={e => setRepeat(e.target.value as typeof repeat)}>
                  <option value="daily">Daily</option>
                  <option value="weekly">Weekly</option>
                  <option value="custom">Custom interval</option>
                </select>
              </label>
              <div data-schedule-kind="weekly" hidden={repeat !== "weekly"}>
                <label>Day
                  <select name="weekday" disabled={cadence !== "repeat" || repeat !== "weekly"} defaultValue={initial.weekday}>
                    {["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"].map((day, idx) => (
                      <option key={idx} value={String(idx)}>{day}</option>
                    ))}
                  </select>
                </label>
              </div>
              <div data-schedule-kind="calendar" hidden={repeat === "custom"}>
                <label>Time<input type="time" name="time" disabled={cadence !== "repeat" || repeat === "custom"} defaultValue={initial.time} /></label>
                <label>Timezone<input type="text" name="timezone" disabled={cadence !== "repeat" || repeat === "custom"} defaultValue={initial.timezone} autoComplete="off" placeholder="America/Los_Angeles" /></label>
                <p className="meta">Daily and weekly times follow this timezone. A skipped clock time skips that occurrence; a repeated time runs once.</p>
              </div>
              <div data-schedule-kind="custom" hidden={repeat !== "custom"}>
                <label>Every<input type="number" name="interval" min={1} disabled={cadence !== "repeat" || repeat !== "custom"} defaultValue={initial.interval} /></label>
                <label>Unit
                  <select name="interval-unit" disabled={cadence !== "repeat" || repeat !== "custom"} defaultValue={initial.intervalUnit}>
                    <option value="minutes">minutes</option>
                    <option value="hours">hours</option>
                    <option value="days">days</option>
                  </select>
                </label>
                <p className="meta">Intervals range from 5 minutes to 7 days.</p>
              </div>
            </fieldset>
            <label>Weekly spending limit <span className="meta">optional, USD</span><input type="number" name="ceiling" min="0.01" step="0.01" disabled={cadence !== "repeat"} defaultValue={initial.ceiling} /></label>
            <p className="meta">One instance at a time. A spending limit requires an agent that reports dollar costs; approval checks this.</p>
          </div>
        </section>

        <div className="sticky-actions">
          <KButton variant="primary" type="submit" name="purpose" value={view.creator ? "recipe" : "workflow"} label={view.creator ? "Preview recipe →" : "Preview workflow →"} />
          {!view.creator && <KButton type="submit" name="purpose" value="recipe" label="Preview recipe to save" />}
          <p className="meta">{view.creator ? "Save the instructions once. You can use the recipe whenever this work comes up." : "Previewing runs no agents. You’ll see the approval and scheduling steps next."}</p>
        </div>
      </PostForm>
    </div>
  );
}

export function RecipePreviewView({ view }: { view: BrowserRecipePreviewView }) {
  const { document: d } = view;
  const evidenceWords = (kinds: readonly string[]) => kinds.map(k => EVIDENCE_KINDS.find(([id]) => id === k)?.[1] ?? k).join(" · ");

  if (view.mode === "recipe") {
    return (
      <div data-kit-page="">
        <a className="meta" href={`/recipes/edit?preview=${view.token}&purpose=recipe`}>← Edit recipe</a>
        <div className="recipe-heading">
          <p className="recipe-kicker">2 · Preview your recipe</p>
          <h1>{d.name}</h1>
          <p className="hint">{d.description || "A reusable starting point for work you do often."}</p>
        </div>
        <section className="card">
          <h2>When someone uses this recipe</h2>
          {view.inputs.length > 0 ? (
            <ol>{view.inputs.map(inp => <li key={inp.key}><strong>{inp.label}</strong><p className="meta">{`{{${inp.key}}}`}{inp.defaultValue ? ` · Default: ${inp.defaultValue}` : " · Answer required each time"}</p></li>)}</ol>
          ) : <p>No questions to answer. The saved scope is ready to preview and use.</p>}
          <p>Each use previews the exact work before creating it. The project’s approval and recovery settings still apply.</p>
        </section>
        <section className="card">
          <h2>Saved instructions</h2>
          <p className="recap">{d.goal}</p>
          <h3>Leave alone</h3>
          <p className="recap">{d.outOfScope ?? "No additional exclusions."}</p>
          <h3>Allowed paths</h3>
          <p>{d.touches.length > 0 ? d.touches.join(", ") : "This project"}</p>
          <h3>Success checks</h3>
          <ul>{d.acceptance.map((c, i) => <li key={i}>{c.statement}<p className="meta">{evidenceWords(c.evidence)}{c.how ? ` · ${c.how}` : ""}</p></li>)}</ul>
          <p className="meta">
            {d.deliverable === "report" ? "Report" : "Code change"} · {d.schedule === null ? "Run once" : d.schedule} · {d.planning === "required" ? "Plan first" : d.planning === "auto" ? "Plan when helpful" : "Use the approved scope directly"}
            {d.costCeilingUsd === null ? "" : ` · $${d.costCeilingUsd} weekly limit`}
          </p>
        </section>
        <section className="card recipe-launch">
          <div>
            {view.saved !== null ? <a className="new-task" href={`/recipes/run?recipe=${view.saved.id}&revision=${view.saved.revision}`}>Use recipe →</a> : (
              <PostForm action="/recipes/save">
                <input type="hidden" name="projectRevision" value={String(view.projectRevision)} />
                <input type="hidden" name="repo" value={view.repo} />
                <input type="hidden" name="preview" value={view.token} />
                <input type="hidden" name="next" value="use" />
                <KButton variant="primary" type="submit" label="Save recipe" />
              </PostForm>
            )}
            <p className="meta">Saving creates no work. Everyone with project access can reuse this copy.</p>
          </div>
          <a href={`/recipes/export?preview=${view.token}`}>Export recipe JSON</a>
        </section>
      </div>
    );
  }

  return (
    <div data-kit-page="">
      <a href={`/recipes/edit?preview=${view.token}`} className="meta">← Edit this workflow</a>
      <div className="recipe-heading">
        <p className="recipe-kicker">3 · Preview</p>
        <h1>{d.name}</h1>
        <p className="hint">{d.description}</p>
      </div>
      <div className="recipe-preview-grid">
        <div>
          <section className="card">
            <h2>What will happen</h2>
            <ol className="recipe-steps">{view.steps.map((s, i) => <li key={i}><strong>{s.title}</strong><p>{s.detail}</p></li>)}</ol>
          </section>
          <section className="card">
            <h2>The agreed work</h2>
            <p className="recap">{d.goal}</p>
            <h3>Leave alone</h3>
            <p className="recap">{d.outOfScope ?? "No additional exclusions."}</p>
            <h3>Allowed paths</h3>
            <p>{d.touches.length > 0 ? d.touches.join(", ") : "This project"}</p>
            <h3>Success checks</h3>
            <ul>{d.acceptance.map((c, i) => <li key={i}><strong>{c.statement}</strong><p className="meta">{evidenceWords(c.evidence)}{c.how ? ` · ${c.how}` : ""}</p></li>)}</ul>
          </section>
        </div>
        <aside>
          <section className="card">
            <h2>Before it starts</h2>
            {view.readiness.map((r, i) => (
              <p key={i}><strong>{r.title}</strong><br /><span className="meta">{r.detail}{r.href !== undefined && <> <a href={r.href}>Open settings →</a></>}</span></p>
            ))}
            <p className="meta">These checks describe current setup. Agent availability and approval are checked again when work starts.</p>
          </section>
          <section className="card">
            <h2>Schedule &amp; control</h2>
            <p>{view.scheduleWords}</p>
            <p>{d.costCeilingUsd === null ? "Uses existing project and agent budget controls." : `Up to $${d.costCeilingUsd.toFixed(2)} per rolling seven days.`}</p>
            <p>{d.schedule !== null ? "Approve the routine once on the next screen. Pause it any time from scheduled work." : view.auto ? "Your signed project policy will be evaluated when you create this workflow." : "Review and approve on the task page. You can stop or resume there."}</p>
          </section>
        </aside>
      </div>
      <div className="card recipe-launch">
        <div>
          {view.targetHref !== null ? <a className="new-task" href={view.targetHref}>Open created workflow →</a> : (
            <PostForm action="/recipes/launch">
              <input type="hidden" name="projectRevision" value={String(view.projectRevision)} />
              <input type="hidden" name="repo" value={view.repo} />
              <input type="hidden" name="preview" value={view.token} />
              <KButton variant="primary" type="submit" label={d.schedule !== null ? "Create scheduled workflow" : view.auto ? "Create workflow" : "Create task for approval"} />
            </PostForm>
          )}
          <p className="meta">{d.schedule !== null ? "Nothing repeats until you turn the schedule on." : "A matching signed policy may start work automatically."} Creating this workflow twice returns the same work.</p>
        </div>
        <div>
          {view.saved !== null ? <a href={`/recipes/start?recipe=${view.saved.id}&revision=${view.saved.revision}`}>Recipe saved · reuse it →</a> : (
            <PostForm action="/recipes/save">
              <input type="hidden" name="projectRevision" value={String(view.projectRevision)} />
              <input type="hidden" name="repo" value={view.repo} />
              <input type="hidden" name="preview" value={view.token} />
              <KButton type="submit" label="Save as a project recipe" />
            </PostForm>
          )}
          <a href={`/recipes/export?preview=${view.token}`}>Export recipe JSON</a>
          <p className="meta">Save or export without running anything. Sharing includes the work definition, never project access or approvals.</p>
        </div>
      </div>
    </div>
  );
}
