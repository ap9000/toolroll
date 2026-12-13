import { AppearancePicker } from "./appearance-picker.js";
import { useContext, useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from "react";
import { VOCABULARY } from "../../design/vocabulary.js";
import type { ResultSlot } from "./task-view.js";
import { useBrowserState } from "../render-env.js";
import { askDraft, keepAskDraft } from "../workspace-client.js";
import { keyed } from "../mutation-key.js";
import {
  KActs, KButton, KChip, KComposer, KCount, KDisclose, KDoc, KDocHeader, KDock, KEmpty, KFacts, KField,
  KGroup, KIcon, KInfoLine, KInput, KLinkButton, KLinkSeg, KNote, KNotice, KNotFound, KPageHeader,
  KPhoneHeader, KRadios, KRow, KSelect, KSlots, KTextarea,
} from "../ui/kit/index.js";
import { ActionCards } from "../chat-cards.js";
import { CoordinatorProposalCard, FormToken, PostForm, ReauthProof, StepUpField } from "../ui/index.js";
import { threadWhen, whenTitle } from "./when.js";
import { EvidenceRecordParts } from "./evidence-record.js";
import type {
  BrowserActionReviewView, BrowserArchiveTasksView, BrowserChatFallbackView, BrowserCodeMapView,
  BrowserDecisionView, BrowserDemoChatView, BrowserDemoExchange, BrowserDemoResultView,
  BrowserEvidenceView, BrowserFastStartView, BrowserFlakyTestsView, BrowserImportTaskView,
  BrowserLedgerView, BrowserMenuView, BrowserNewTaskView, BrowserNotFoundView, BrowserNoticePageView,
  BrowserRefusalView,
  BrowserProjectBrowseView, BrowserProjectDetailView, BrowserProjectGithubView, BrowserProjectOutsideAddView,
  BrowserProjectPickView, BrowserQueueOrderView, BrowserReleaseSheetView, BrowserRunView,
  BrowserSweepView, BrowserTaskHistoryProblemView, BrowserTaskLandView, BrowserTaskResumeView,
  BrowserWelcomeView,
} from "./extra-types.js";
// The act timeout (act.ts ACT_TIMEOUT_MS), held here so this page never pulls act.js onto other pages' critical path
// (a shared chunk cost the task page, result tab and Agents Live a request each); decide-deck.tsx does the same.
const ACT_TIMEOUT_MS = 15_000;

const EVENT_KINDS: ReadonlyArray<readonly [string, string]> = [
  ["", "All events"],
  ["work", "Work"],
  ["request", "Requests"],
  ["access", "Access"],
  ["sign-in", "Sign-ins"],
  ["policy", "Policy changes"],
];

const sentenceCase = (s: string) => s === "" ? "" : s[0]!.toUpperCase() + s.slice(1);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** A kit field whose control is given whole (k-field markup). */
const LabelField = ({ id, label, children }: { id: string; label: string; children: ReactElement }) => <div className="k-field"><label className="k-label" htmlFor={id}>{label}</label>{children}</div>;

function humanBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}


/** Toolroll's passkeys are made for its own domain (companion/webauthn.ts PASSKEY_RP_ID): a browser can use them only on
 * that domain or under it. Anywhere else (localhost, an IP, a tailnet name) the phone approves. */
const PASSKEY_DOMAIN = "toolroll.dev";
function browserPasskeyWorks(): boolean {
  if (typeof location === "undefined") return false;
  const host = location.hostname.toLowerCase();
  return host === PASSKEY_DOMAIN || host.endsWith(`.${PASSKEY_DOMAIN}`);
}

export function LedgerView({ view }: { view: BrowserLedgerView }) {
  const activeCount = [view.filters.project, view.filters.actor, view.filters.source, view.filters.outcome, view.filters.task].filter(Boolean).length;
  return (
    <div className="h-page h-ledger" data-kit-page="">
      <KPageHeader
        title="Audit log"
        ctx="What people and tokens did, newest first. Times in UTC."
        right={<KLinkButton sm variant="ghost" href={view.csvHref} download label="Export CSV" />}
      />
      <div className="h-tools-row">
        <section className="h-chain" aria-label="Audit log integrity">
          {view.chain.ok ? (
            <KInfoLine>
              <span data-ledger-chain="ok">
                Chain verified · {view.chain.entries} entries through #{view.chain.through ?? 0} · head{" "}
                <span className="k-mono">{view.chain.head.slice(0, 16)}…</span>
                {view.chain.checkedAt !== null && ` · checked in full ${view.chain.checkedAt.slice(11, 16)} UTC`}
              </span>
            </KInfoLine>
          ) : (
            <KNotice>
              <span data-ledger-chain="broken">Chain broken: {view.chain.problemWhat ?? "the chain doesn't verify"}</span>
            </KNotice>
          )}
          {view.chain.latest !== null && (
            <KNote>
              Latest checkpoint ({view.chain.latest.at.slice(0, 16).replace("T", " ")} UTC). Copy it somewhere outside this machine:{" "}
              <span className="k-mono h-select">{view.chain.latest.through}:{view.chain.latest.hash}</span>
            </KNote>
          )}
          {view.chain.canCheckpoint && (
            <PostForm action="/ledger/checkpoint" className="h-inline">
              <KButton sm type="submit" label="Make a checkpoint" />
            </PostForm>
          )}
          <KDisclose summary="Audit export">
            <form method="get" action="/ledger/export" className="h-filters h-export" aria-label="Audit export">
              <LabelField id="ledger-from" label="From"><input className="k-input" id="ledger-from" type="date" name="from" defaultValue={view.chain.exportStart} required /></LabelField>
              <LabelField id="ledger-to" label="To"><input className="k-input" id="ledger-to" type="date" name="to" defaultValue={view.chain.exportEnd} required /></LabelField>
              <div className="k-acts"><KButton sm type="submit" label="Download" /></div>
            </form>
            <KNote>Every entry in the range with its seal, and a full record for each task it names. JSON.</KNote>
          </KDisclose>
        </section>

        <KDisclose summary={`Filters · ${activeCount === 0 ? "all actions" : `${activeCount} active`}`} open={activeCount > 0}>
          <form method="get" action="/ledger" className="h-filters" aria-label="Filter the audit log">
            <LabelField id="ledger-project" label="Project"><KSelect id="ledger-project" name="project" wide defaultValue={view.filters.project} items={[["", "All your projects"], ...view.projects.map(p => [p.path, p.name] as const)]} /></LabelField>
            <LabelField id="ledger-actor" label="Person or worker"><input className="k-input" id="ledger-actor" type="text" name="actor" defaultValue={view.filters.actor} placeholder="Anyone" /></LabelField>
            <LabelField id="ledger-source" label="Events"><KSelect id="ledger-source" name="source" wide defaultValue={view.filters.source} items={EVENT_KINDS} /></LabelField>
            <LabelField id="ledger-outcome" label="Outcome"><input className="k-input" id="ledger-outcome" type="text" name="outcome" defaultValue={view.filters.outcome} placeholder="Any outcome" /></LabelField>
            <LabelField id="ledger-task" label="Task"><input className="k-input" id="ledger-task" type="text" name="task" defaultValue={view.filters.task} placeholder="Any task" /></LabelField>
            <div className="k-acts">
              <KButton sm type="submit" label="Filter" />
              <KLinkButton sm variant="ghost" href="/ledger" label="Clear" />
            </div>
          </form>
        </KDisclose>
      </div>

      {view.rows.length === 0 ? (
        <KEmpty
          title={activeCount === 0 ? "Nothing yet." : "No actions match these filters."}
          text={activeCount === 0 ? "Approvals, invites, tokens and sign-ins appear here." : "Clear the filters to see every action."}
        />
      ) : (
        <div className="h-audit-list" aria-label="Action history">
          {view.rows.map(row => (
            <article key={row.id} className="h-audit" data-ledger-id={row.id}>
              <span className="h-audit-time k-num">
                <time dateTime={row.at} title={whenTitle(row.at)}>{whenTitle(row.at)}</time>
              </span>
              <span className="h-audit-what">
                <a className="h-actor" href={row.actorHref} title="Only this actor's actions">{row.actor}</a> {row.action}
                {row.detail !== null && <span className="h-audit-detail">{row.detail}</span>}
              </span>
              <span className="h-audit-place">
                {row.place}{" "}
                {row.subject !== null && <a className={row.subject.mono ? "k-link k-mono" : "k-link"} href={row.subject.href}>{row.subject.label}</a>}
              </span>
              <span className="h-audit-out">{row.outcome} · {row.source}</span>
            </article>
          ))}
        </div>
      )}

      <div className="h-foot-row">
        {(view.newestHref !== null || view.nextHref !== null) && (
          <KActs>
            {view.newestHref !== null && <KLinkButton sm variant="ghost" href={view.newestHref} label="Newest actions" />}
            {view.nextHref !== null && <KLinkButton sm variant="ghost" href={view.nextHref} rel="next" label="Older actions" />}
          </KActs>
        )}
        <KNote>Accepted requests record acceptance; worker events record results. History starts from the upgrade that added it. Review evidence is on each task or run. The CSV holds every matching action.</KNote>
      </div>
    </div>
  );
}

export function MenuView({ view }: { view: BrowserMenuView }) {
  return (
    <div data-kit-page="">
      {view.sections.map(sec => (
        <div key={sec.label}>
          <h2 className="menu-group-label">{sec.label}</h2>
          <div className="menu-list">
            {sec.rows.map(r => (
              <a key={r.href} className="menu-row" href={r.href}>
                <strong>{r.label}</strong>
                <span className="meta">{r.hint}</span>
              </a>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

export function NotFoundView({ view }: { view: BrowserNotFoundView }) {
  return <KNotFound path={view.path} title={view.title} {...(view.text === undefined ? {} : { text: view.text })} />;
}

/** A refused request, said in place: the same markup the server's own refusal page has (server/refuse.ts). */
export function RefusalView({ view }: { view: BrowserRefusalView }) {
  return <div className="k-refusal">{view.notFound !== null
    ? <KNotFound path={view.notFound.path} title={view.notFound.title} text={view.notFound.text} />
    : <div className="k-doc"><a className="k-backlink" href={view.backHref}>Back</a><header className="k-dh"><div><h1>Request refused</h1></div></header>
      <KNotice>{view.message}</KNotice>
      <KActs>{view.act === null ? <KLinkButton variant="outline" href={view.backHref} label="Go back" /> : <KLinkButton variant="primary" href={view.act.href} label={view.act.label} />}</KActs></div>}</div>;
}

export function NoticePageView({ view }: { view: BrowserNoticePageView }) {
  return (
    <div data-kit-page="">
      <h1>{view.heading}</h1>
      <p>{view.body}</p>
      <p className="refusal-back"><a className="button-link" href={view.backHref}>{view.backLabel}</a></p>
    </div>
  );
}

export function ProjectDetailView({ view }: { view: BrowserProjectDetailView }) {
  const primary = view.open ? (
    <KLinkButton variant="primary" lead="plus" label="New task" href="/tasks/new" className="k-desk-only" />
  ) : (
    <PostForm action="/projects/select" id="project-open">
      <input type="hidden" name="return" value={view.selfHref} />
      <input type="hidden" name="path" value={view.path} />
      <KButton variant="primary" type="submit" label="Open project" className="k-desk-only" />
    </PostForm>
  );

  const countLink = (n: number, words: string, href: string) =>
    view.open && n > 0 ? <a className="k-link" href={href}>{n} {words}</a> : <span>{n} {words}</span>;

  return (
    <div data-kit-page="">
      <KPhoneHeader title={view.name} back="/projects" />
      <KDoc>
        <KDocHeader
          back={["/projects", "Projects"]}
          title={view.name}
          meta={<><code className="k-mono">{view.shortPath}</code> · {view.openedWords}</>}
          right={primary}
          same
        />
        <section className="k-sec" aria-labelledby="p-now">
          <h3 id="p-now">Now</h3>
          {view.peek === null ? <KNote>Not scanned yet.</KNote> : (
            <p>
              {countLink(view.peek.waiting, view.peek.waiting === 1 ? "needs you" : "need you", "/")} ·{" "}
              {countLink(view.peek.running, "running", "/")} ·{" "}
              {countLink(view.peek.queued, "queued", "/?view=order")} ·{" "}
              {countLink(view.peek.doneRecently, "built today", "/?view=done")}
            </p>
          )}
        </section>
        <section className="k-sec" aria-labelledby="p-tasks">
          <h3 id="p-tasks">Tasks</h3>
          {view.tasks.length === 0 ? (
            <KNote>Nothing needs you or is running in {view.name}.</KNote>
          ) : (
            <>
              {view.tasks.map((t, i) => (
                <KRow
                  key={i}
                  href={t.href}
                  chip={t.needs ? <KChip word="Needs you" tone="needs" /> : <KChip word="Running" tone="live" />}
                  title={t.title}
                  desc={t.reason}
                  wait={t.needs}
                  meta={t.age !== null ? <span className="k-num">{t.age}</span> : undefined}
                />
              ))}
              {view.moreTasks > 0 && (
                <KNote>{view.open ? <a className="k-link" href="/">{view.moreTasks} more in Work</a> : `${view.moreTasks} more`}</KNote>
              )}
            </>
          )}
        </section>
        <section className="k-sec" aria-labelledby="p-setup">
          <h3 id="p-setup">Setup</h3>
          <KFacts
            rows={[
              ["Folder", <code className="k-mono">{view.path}</code>],
              ...(view.setup.checks !== null ? [["Checks", <a className="k-link" href={view.setup.checks.href}>{view.setup.checks.level}</a>] as const] : []),
              ...(view.setup.pullRequests !== null ? [["Pull requests", <a className="k-link" href={view.setup.pullRequests.href}>{view.setup.pullRequests.on ? "On" : "Off"}</a>] as const] : []),
              ["Knowledge", <a className="k-link" href={view.setup.knowledgeHref}>Open knowledge</a>],
              ...(view.setup.codeMapHref !== null ? [["Code map", <a className="k-link" href={view.setup.codeMapHref}>Open code map</a>] as const] : []),
              ...(view.setup.flakyHref !== null ? [["Flaky tests", <a className="k-link" href={view.setup.flakyHref}>Open flaky tests</a>] as const] : []),
            ]}
          />
          {view.setup.settingsHref !== null && (
            <KNote>Network access, the sandbox and removing the project are in <a className="k-link" href={view.setup.settingsHref}>Settings → Project</a>.</KNote>
          )}
        </section>
        {view.activity !== null && (
          <section className="k-sec" aria-labelledby="p-activity">
            <h3 id="p-activity">Activity</h3>
            {view.activity.unavailable ? (
              <KNotice>Activity is unavailable right now. Nothing changed. Reload the page to try again.</KNotice>
            ) : (
              <>
                <KNote>{view.activity.scope}</KNote>
                {view.activity.limitNote !== null && <KNote>{view.activity.limitNote}</KNote>}
                {view.activity.metrics.map(m => (
                  <KDisclose key={m.label} summary={`${m.label} · ${m.value}`}>
                    <KNote>{m.detail}</KNote>
                    {m.rows.length === 0 ? <KNote>No tasks in this group.</KNote> : m.rows.map((r, idx) => (
                      <KRow
                        key={idx}
                        href={r.href}
                        chip={null}
                        title={r.title}
                        desc={r.desc}
                        meta={r.elapsed !== null ? <span className="k-num">{r.elapsed}</span> : undefined}
                      />
                    ))}
                  </KDisclose>
                ))}
              </>
            )}
          </section>
        )}
      </KDoc>
      <KDock>
        {view.open ? <KLinkButton variant="primary" lead="plus" label="New task" href="/tasks/new" /> : (
          <KButton variant="primary" type="submit" form="project-open" label="Open project" />
        )}
      </KDock>
    </div>
  );
}

export function ProjectBrowseView({ view }: { view: BrowserProjectBrowseView }) {
  const browseHref = (p: string) => `/projects/browse?at=${encodeURIComponent(p)}`;
  return (
    <div data-kit-page="">
      <KPhoneHeader title="Choose a folder" back="/projects" />
      <KDoc>
        <KDocHeader
          back={["/projects", "Projects"]}
          title="Choose a folder"
          meta={<code className="k-mono">{view.here}</code>}
          right={view.parentHref !== null ? <KLinkButton sm variant="ghost" lead="back" href={view.parentHref} label="Up one folder" /> : undefined}
          same
        />
        {view.roots.length > 1 && (
          <KLinkSeg label="Projects folders" current={view.root} items={view.roots.map(r => ({ key: r.path, label: r.name, href: r.href }))} />
        )}
        <div>
          {view.entries.length === 0 ? <KNote>This folder has no folders inside.</KNote> : view.entries.map(e => (
            <KRow
              key={e.path}
              href={e.href}
              chip={null}
              title={e.name}
              desc={e.registered ? "Project" : e.git ? "Git repository" : "Folder"}
              action={e.git ? (
                <PostForm action="/projects/open">
                  <input type="hidden" name="path" value={e.path} />
                  <KButton sm type="submit" label={e.registered ? "Open" : "Add and open"} />
                </PostForm>
              ) : <KLinkButton sm variant="ghost" href={browseHref(e.path)} label="Open folder" />}
            />
          ))}
        </div>
        <KNote>Git repositories are listed first and can be added. Showing folders under <code className="k-mono">{view.rootShort}</code>.</KNote>
      </KDoc>
    </div>
  );
}

export function ProjectGithubView({ view }: { view: BrowserProjectGithubView }) {
  const listBtn = (label: string, primary: boolean) => (
    <PostForm action="/projects/github">
      <KButton sm variant={primary ? "primary" : "outline"} type="submit" label={label} />
    </PostForm>
  );
  const instead = <KLinkButton sm variant="ghost" href="/projects/browse" label="Choose a folder instead" />;

  return (
    <div data-kit-page="">
      <KPhoneHeader title="Add from GitHub" back="/projects" />
      <KDoc>
        <KDocHeader
          back={["/projects", "Projects"]}
          title="Add from GitHub"
          meta="Repositories the GitHub CLI on this computer can see."
          right={view.state !== "unlisted" ? listBtn("Refresh list", false) : undefined}
          same
        />
        {view.localUnanswered && <KNotice>Your projects folder didn’t answer, so copies already on this computer aren’t matched yet. Try again in a moment.</KNotice>}
        <div>
          {view.state === "unlisted" ? (
            <KEmpty title="Your repositories aren’t listed yet." text="Toolroll asks the GitHub CLI signed in on this computer." action={<KActs>{listBtn("List repositories", true)}</KActs>} />
          ) : view.state === "gh-missing" ? (
            <KEmpty title="The GitHub CLI isn’t installed on this computer." text="Install gh on the computer running Toolroll (brew install gh), sign in with gh auth login, then check again." action={<KActs>{listBtn("Check again", false)}{instead}</KActs>} />
          ) : view.state === "gh-auth" ? (
            <KEmpty title="The GitHub CLI isn’t signed in." text="In a terminal on the computer running Toolroll, run gh auth login, then check again." action={<KActs>{listBtn("Check again", false)}{instead}</KActs>} />
          ) : view.state === "error" ? (
            <>{<KNotice>{view.errorMessage ?? "Couldn't list repositories."} Nothing changed.</KNotice>}<KActs>{listBtn("Try again", false)}</KActs></>
          ) : view.repos.length === 0 ? (
            <KEmpty title="No repositories to list." text="The GitHub account signed in on this computer has none." />
          ) : (
            <>
              <KGroup label="Repositories" count={<KCount n={view.repos.length} />} />
              {view.repos.map(r => (
                <KRow
                  key={r.nameWithOwner}
                  href={`https://github.com/${r.nameWithOwner}`}
                  chip={null}
                  title={r.nameWithOwner}
                  desc={
                    <>
                      {r.description !== "" && <>{r.description} · </>}
                      {r.localPath === null ? (
                        <>{r.isPrivate ? "Private" : "Public"}{r.updatedAge !== null ? ` · updated ${r.updatedAge}` : ""}</>
                      ) : r.isRegistered ? (
                        <>Project <code className="k-mono">{r.localName}</code></>
                      ) : (
                        <>Already cloned at <code className="k-mono">{r.localShort}</code></>
                      )}
                    </>
                  }
                  action={
                    r.localPath !== null && r.isOpen && r.selfHref !== null ? (
                      <KLinkButton sm variant="ghost" href={r.selfHref} label="Open now" />
                    ) : r.localPath !== null ? (
                      <PostForm action="/projects/open">
                        <input type="hidden" name="path" value={r.localPath} />
                        <KButton sm type="submit" label={r.isRegistered ? "Open" : "Add and open"} />
                      </PostForm>
                    ) : view.cloneReady ? (
                      <PostForm action="/projects/onboard-preview">
                        <input type="hidden" name="repo" value={r.nameWithOwner} />
                        <input type="hidden" name="root" value="0" />
                        <KButton sm type="submit" label="Clone here" />
                      </PostForm>
                    ) : <span className="k-muted">Choose a projects folder first</span>
                  }
                />
              ))}
            </>
          )}
        </div>
      </KDoc>
    </div>
  );
}

function PickChosenCard({ chosen }: { chosen: NonNullable<BrowserProjectPickView["chosen"]> }) {
  const text = chosen.refusal !== null ? chosen.refusal
    : chosen.state === "open" ? "Already a project here."
    : chosen.state === "outside" ? "It’s outside your projects folder, so Toolroll asks for your password."
    : chosen.state === "blocked" ? "It’s outside your projects folder. Only an approver signed in with a password can add it."
    : "Adds it as a project.";

  const form = (label: string, needsTypedPassword: boolean) => (
    <PostForm action="/projects/open">
      <input type="hidden" name="return" value="/projects" />
      <input type="hidden" name="path" value={chosen.path} />
      <input type="hidden" name="via" value="path" />
      {needsTypedPassword && (
        <ReauthProof kind="typed-password" field="password">
          <div className="k-field">
            <label className="k-label" htmlFor="pick-password">Your password</label>
            <KInput id="pick-password" type="password" name="password" data-so-typed="" autoComplete="current-password" required />
          </div>
        </ReauthProof>
      )}
      <KActs><KButton type="submit" variant="primary" label={label} /></KActs>
    </PostForm>
  );

  return (
    <div aria-label={`Add ${chosen.name}`}>
      <KSlots
        status={<h2>{chosen.name}</h2>}
        text={<><code className="k-mono">{chosen.shortPath}</code> · {text}</>}
        acts={chosen.refusal !== null || chosen.state === "blocked" ? null
          : chosen.state === "open" ? form("Open", false)
          : chosen.state === "outside" ? form("Add and open", true)
          : form("Add and open", false)}
        terms=""
      />
    </div>
  );
}

export function ProjectPickView({ view }: { view: BrowserProjectPickView }) {
  const gits = view.entries.filter(e => e.git).length;
  return (
    <div data-kit-page="">
      <KPhoneHeader title="Choose a repository" back="/projects" />
      <KDoc>
        <KDocHeader
          back={["/projects", "Projects"]}
          title="Choose a repository"
          meta={view.at !== null ? (
            <nav className="k-mono" aria-label="Folder">
              {view.at.crumbs.map((c, i) => (
                <span key={i}>
                  {i > 0 && <span aria-hidden="true"> / </span>}
                  {c.href === null ? <span aria-current="location">{c.label}</span> : <a className="k-link" href={c.href}>{c.label}</a>}
                </span>
              ))}
            </nav>
          ) : undefined}
          same
        />
        {view.problem !== null && <KNotice>{view.problem}</KNotice>}
        {view.said !== null && <KInfoLine>{view.said}</KInfoLine>}
        {view.chosen !== null && <PickChosenCard chosen={view.chosen} />}
        {(view.shortcuts.length > 0 || view.at?.upHref != null) && (
          <nav className="k-acts" aria-label="Go to">
            {view.at?.upHref != null && <KLinkButton sm lead="back" href={view.at.upHref} label="Up one folder" />}
            {view.shortcuts.map(s => <KLinkButton key={s.href} sm variant="ghost" href={s.href} label={s.label} />)}
          </nav>
        )}
        <div>
          {view.lookProblem !== null ? <KNotice>{view.lookProblem}</KNotice>
            : view.entries.length === 0 && view.chosen !== null ? null
            : view.entries.length === 0 ? <KEmpty title="No repositories here." text={view.at?.upHref ? "Go up one folder, or try a shortcut." : "Try a shortcut."} />
            : (
              <>
                {gits === 0 && <KNote>No repositories here. Open a folder to look inside it.</KNote>}
                <KGroup label="Folders" count={<KCount n={view.entries.length} />} />
                {view.entries.map(e => (
                  <KRow
                    key={e.href}
                    href={e.href}
                    chip={e.git ? <KChip word={e.registered ? "Project" : "Git repository"} /> : null}
                    title={e.name}
                    desc={e.git ? (e.registered ? "Already added" : "Choose to add it") : "Folder"}
                  />
                ))}
              </>
            )}
        </div>
      </KDoc>
    </div>
  );
}

export function ProjectOutsideAddView({ view }: { view: BrowserProjectOutsideAddView }) {
  const title = "Add a project from outside your projects folder";
  return (
    <div data-kit-page="">
      <KPhoneHeader title={title} back="/projects" />
      <KDoc>
        <KDocHeader back={["/projects", "Projects"]} title={title} same />
        <PickChosenCard chosen={{ name: view.name, path: view.path, shortPath: view.shortPath, state: "outside", refusal: null }} />
      </KDoc>
    </div>
  );
}

export function CodeMapView({ view }: { view: BrowserCodeMapView }) {
  const hrefOf = (extra: Record<string, string>) => {
    const params = new URLSearchParams(view.versionId === null ? extra : { v: String(view.versionId), ...extra });
    return `${view.base}?${params.toString()}`;
  };
  const atTop = view.subview?.kind === "overview";

  return (
    <div data-kit-page="">
      <KPhoneHeader title="Code map" back={view.backHref} />
      <KDoc>
        <KDocHeader
          back={[view.base.replace(/\/map$/, ""), view.name]}
          title="Code map"
          meta={view.meta}
          right={view.canRefresh ? (
            <PostForm action={`${view.base}/refresh`}>
              <input type="hidden" name="return" value={view.selfHref} />
              <input type="hidden" name="repo" value={view.repo} />
              <KButton sm type="submit" label="Check now" />
            </PostForm>
          ) : undefined}
          same
        />
        {view.problem !== null ? <KNotice>{view.problem}</KNotice> : view.said !== null ? <KInfoLine>{view.said}</KInfoLine> : null}
        {view.statusWarn !== null && (view.statusWarn.tone === "notice" ? <KNotice>{view.statusWarn.text}</KNotice> : <KInfoLine>{view.statusWarn.text}</KInfoLine>)}
        {view.emptyState !== null ? <KEmpty title={view.emptyState.title} text={view.emptyState.text} /> : (
          <>
            <form className="cm-search" method="get" action={view.base} role="search">
              {view.versionId !== null && <input type="hidden" name="v" value={String(view.versionId)} />}
              <KInput id="cm-q" name="q" type="search" defaultValue={view.subview?.kind === "search" ? view.subview.query : ""} aria-label="Search files and exported names" placeholder="Search files and exported names" />
              <KButton sm type="submit" label="Search" />
            </form>
            {view.provenance !== null && (
              <KDisclose summary="Where this comes from">
                <KNote>{view.provenance.label}</KNote>
                <KFacts
                  rows={[
                    ["Remote", view.remoteUrl === null ? "None" : <code className="k-mono cm-path">{view.remoteUrl}</code>],
                    ["Files", view.provenance.filesSummary],
                    ...(view.provenance.unreadable !== null ? [["Unreadable", view.provenance.unreadable] as const] : []),
                    ...(view.provenance.withheld !== null ? [["Withheld", view.provenance.withheld] as const] : []),
                    ...(view.provenance.notFollowed !== null ? [["Not followed", view.provenance.notFollowed] as const] : []),
                    ...(view.provenance.leftOut !== null ? [["Left out", view.provenance.leftOut] as const] : []),
                  ]}
                />
                <KNote>require() calls aren't counted. Other languages show paths and sizes only.</KNote>
                {view.provenance.warnings.map((w, i) => <KNote key={i}>{w}</KNote>)}
                {view.provenance.proxy !== null && <KNote>Read through your proxy at {view.provenance.proxy}.</KNote>}
                {view.provenance.enforced !== null && <KNote>{view.provenance.enforced}</KNote>}
              </KDisclose>
            )}
            {!atTop && <p><a className="k-link" href={hrefOf({})}>All areas</a></p>}

            {view.subview?.kind === "overview" && (
              <>
                <section className="k-sec" aria-labelledby="cm-areas">
                  <h3 id="cm-areas">Areas</h3>
                  {view.subview.areas.length === 0 ? <KNote>This repository is empty.</KNote> : (
                    <ul className="cm-list">
                      {view.subview.areas.map(a => (
                        <li key={a.id} className="cm-item">
                          <a className="k-link cm-title" href={hrefOf({ area: a.id })}>{a.name}</a>
                          <span className="cm-meta">
                            {plural(a.files, "file")}
                            {a.languages.length > 0 && ` · ${a.languages.join(", ")}`}
                            {a.tests > 0 && ` · ${plural(a.tests, "test")}`}
                          </span>
                          {a.uses.length > 0 && (
                            <span className="cm-meta">Uses {a.uses.map((u, i) => <span key={u.id}>{i > 0 && ", "}<a className="k-link" href={hrefOf({ area: u.id })}>{u.name}</a></span>)}</span>
                          )}
                          {a.usedBy.length > 0 && (
                            <span className="cm-meta">Used by {a.usedBy.map((u, i) => <span key={u.id}>{i > 0 && ", "}<a className="k-link" href={hrefOf({ area: u.id })}>{u.name}</a></span>)}</span>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
                {view.subview.report !== null && (
                  <section className="k-sec" aria-labelledby="cm-report">
                    <h3 id="cm-report">Builds with and without the map</h3>
                    {!view.subview.report.enough && <KNote>Not enough builds in both groups yet to compare reliably.</KNote>}
                    <KFacts rows={view.subview.report.rows.map(r => [r.label, `With ${r.map} · without ${r.holdout}`] as const)} />
                  </section>
                )}
              </>
            )}

            {view.subview?.kind === "search" && (
              <section className="k-sec" aria-labelledby="cm-found">
                <h3 id="cm-found">{plural(view.subview.hits.length, "match", "matches")}</h3>
                {view.subview.hits.length === 0 ? <KNote>Nothing in this version matches.</KNote> : (
                  <ul className="cm-list">
                    {view.subview.hits.map((h, i) => (
                      <li key={i} className="cm-item">
                        <a className="k-link cm-title" href={hrefOf({ file: h.path })}>{h.name ?? h.path}</a>
                        {h.name !== null && <span className="cm-meta">{h.path}{h.line !== null && ` · line ${h.line}`}</span>}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            )}

            {view.subview?.kind === "area-missing" && <KNotice>That area isn't in this version of the map.</KNotice>}
            {view.subview?.kind === "file-missing" && <KNotice>That file isn't in this version of the map.</KNotice>}

            {view.subview?.kind === "area" && (
              <>
                <section className="k-sec" aria-labelledby="cm-area">
                  <h3 id="cm-area">{view.subview.name}</h3>
                  <KFacts
                    rows={[
                      ["Files", String(view.subview.filesCount)],
                      ["Tests", String(view.subview.testsCount)],
                      ...(view.subview.entryPoints.length > 0 ? [["Entry points", view.subview.entryPoints.map((e, i) => <span key={e}>{i > 0 && ", "}<a className="k-link" href={hrefOf({ file: e })}>{e}</a></span>)] as const] : []),
                      ...(view.subview.external.length > 0 ? [["Packages", view.subview.external.join(", ")] as const] : []),
                      ...(view.subview.uses.length > 0 ? [["Uses", view.subview.uses.map((u, i) => <span key={u.id}>{i > 0 && ", "}<a className="k-link" href={hrefOf({ area: u.id })}>{u.id}</a> ({u.count})</span>)] as const] : []),
                      ...(view.subview.usedBy.length > 0 ? [["Used by", view.subview.usedBy.map((u, i) => <span key={u.id}>{i > 0 && ", "}<a className="k-link" href={hrefOf({ area: u.id })}>{u.id}</a> ({u.count})</span>)] as const] : []),
                    ]}
                  />
                </section>
                <section className="k-sec" aria-labelledby="cm-files">
                  <h3 id="cm-files">Files</h3>
                  <ul className="cm-list">
                    {view.subview.files.map(f => (
                      <li key={f.path} className="cm-item">
                        <a className="k-link cm-title" href={hrefOf({ file: f.path })}>{f.path}</a>
                        <span className="cm-meta">{f.lang} · {plural(f.bytes, "byte")}{f.test !== null && ` · Tests: ${f.test}`}</span>
                        {f.symbolsCount > 0 && (
                          <span className="cm-meta">
                            Exported names: {f.symbolsSample.join(", ")}
                            {f.symbolsCount > f.symbolsSample.length ? ` and ${f.symbolsCount - f.symbolsSample.length} more` : ""}
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                  {view.subview.moreFiles > 0 && <KNote>{view.subview.moreFiles} more. Search to find them.</KNote>}
                </section>
              </>
            )}

            {view.subview?.kind === "file" && (
              <>
                <section className="k-sec" aria-labelledby="cm-file">
                  <h3 id="cm-file"><code className="k-mono cm-path">{view.subview.path}</code></h3>
                  {view.subview.githubUrl !== null && (
                    <p><a className="k-link" rel="noopener noreferrer" target="_blank" href={view.subview.githubUrl}>Open on GitHub at {view.subview.commitShort}</a></p>
                  )}
                  <KFacts
                    rows={[
                      ["Area", <a className="k-link" href={hrefOf({ area: view.subview.area })}>{view.subview.area}</a>],
                      ["Language", view.subview.lang],
                      ...(view.subview.test !== null ? [["Tests", <a className="k-link" href={hrefOf({ file: view.subview.test })}>{view.subview.test}</a>] as const] : []),
                    ]}
                  />
                </section>
                <section className="k-sec" aria-labelledby="cm-names">
                  <h3 id="cm-names">Exported names</h3>
                  {view.subview.symbols.length === 0 ? (
                    <KNote>{view.subview.state === "read" ? "None." : "Names and imports aren't read for this file."}</KNote>
                  ) : (
                    <ul className="cm-list">
                      {view.subview.symbols.map((s, i) => (
                        <li key={i} className="cm-item"><span className="cm-title">{s.name}</span><span className="cm-meta">{s.kind} · line {s.line}</span></li>
                      ))}
                    </ul>
                  )}
                </section>
                <section className="k-sec" aria-labelledby="cm-imports">
                  <h3 id="cm-imports">Imports</h3>
                  {view.subview.imports.length === 0 ? <KNote>None.</KNote> : (
                    <ul className="cm-list">
                      {view.subview.imports.map((imp, i) => (
                        <li key={i} className="cm-item"><a className="k-link cm-title" href={hrefOf({ file: imp.path })}>{imp.path}</a><span className="cm-meta">line {imp.line}</span></li>
                      ))}
                    </ul>
                  )}
                </section>
                <section className="k-sec" aria-labelledby="cm-by">
                  <h3 id="cm-by">Imported by</h3>
                  {view.subview.importedBy.length === 0 ? <KNote>None.</KNote> : (
                    <ul className="cm-list">
                      {view.subview.importedBy.map((imp, i) => (
                        <li key={i} className="cm-item"><a className="k-link cm-title" href={hrefOf({ file: imp.path })}>{imp.path}</a><span className="cm-meta">line {imp.line}</span></li>
                      ))}
                    </ul>
                  )}
                </section>
              </>
            )}
          </>
        )}
      </KDoc>
    </div>
  );
}

export function FlakyTestsView({ view }: { view: BrowserFlakyTestsView }) {
  const fixForm = (title: string, goal: string, returnTo: string) => (
    <PostForm action="/tasks/add">
      <input type="hidden" name="return" value={returnTo} />
      <input type="hidden" name="title" value={title} />
      <input type="hidden" name="goal" value={goal} />
      <input type="hidden" name="repo" value={view.repo} />
      <KButton sm type="submit" label="Make a task to fix it" />
    </PostForm>
  );

  if (view.mode.kind === "row") {
    return (
      <div data-kit-page="">
        <KPhoneHeader title="Flaky test" back={view.backHref} />
        <KDoc>
          <KDocHeader
            back={[view.backHref, "Flaky tests"]}
            title={view.mode.name}
            meta={view.mode.status}
            right={fixForm(view.mode.fixTitle, view.mode.fixGoal, view.backHref)}
          />
          <KFacts rows={view.mode.facts} />
          <section className="k-sec" aria-labelledby="f-history">
            <h3 id="f-history">History</h3>
            {view.mode.history.length === 0 ? <KNote>No history recorded.</KNote> : view.mode.history.map((h, i) => (
              <KRow key={i} chip={null} title={h.kindWords} desc={h.desc} meta={<span className="k-num">{h.age}</span>} />
            ))}
          </section>
        </KDoc>
      </div>
    );
  }

  return (
    <div data-kit-page="">
      <KPhoneHeader title="Flaky tests" back={view.backHref} />
      <KDoc>
        <KDocHeader back={[view.backHref, view.name]} title="Flaky tests" meta="Mixed outcomes under recorded conditions" />
        {!view.mode.complete && (
          <KNote>Not enough recorded history: test results are kept for 180 days, so {view.mode.days} days can't be counted in full.</KNote>
        )}
        {view.mode.rows.length === 0 ? (view.mode.complete && <KEmpty title="No mixed outcomes recorded" />) : (
          <div className="flaky-rows">
            {view.mode.rows.map(r => (
              <KRow
                key={r.key}
                href={r.href}
                chip={<KChip word={r.status} dot={false} />}
                title={r.name}
                desc={r.desc}
                meta={<span className="k-num">{r.age}</span>}
                action={fixForm(r.fixTitle, r.fixGoal, view.selfHref)}
              />
            ))}
          </div>
        )}
        <KDisclose summary="What this covers">
          <KNote>{view.mode.coverageWords}</KNote>
          {view.mode.notPaired > 0 && <KNote>{view.mode.notPaired} GitHub re-run{view.mode.notPaired === 1 ? "" : "s"} not paired.</KNote>}
          <KNote>Not recorded: network, other processes, time of day.</KNote>
        </KDisclose>
      </KDoc>
    </div>
  );
}

export function ArchiveTasksView({ view }: { view: BrowserArchiveTasksView }) {
  const [password, setPassword] = useState("");
  const totalCount = view.groups.reduce((acc, g) => acc + g.items.length, 0);

  return (
    <div className="put-away" data-kit-page="">
      <nav className="kit-crumbs" aria-label="Breadcrumb">
        <ol><li><a href="/">Work</a></li><li><span aria-current="page">Archive old tasks</span></li></ol>
      </nav>
      <h1>Archive old tasks</h1>
      <p className="kit-state">
        {totalCount === 0
          ? "Old releases, routine runs and fixed CI notices are archived automatically."
          : `${totalCount} ${totalCount === 1 ? "task" : "tasks"} can be archived. They leave every list and keep their history.`}
      </p>
      {view.problem !== null && <p className="kit-problem" role="alert">{view.problem}</p>}
      {view.releasesSkipped !== null && <p className="kit-hint">Release tasks were left out: {view.releasesSkipped}.</p>}
      <form method="get" action="/tasks/archive" className="put-away-days">
        <label>
          Also finished tasks untouched for{" "}
          <input type="number" name="days" min={1} max={365} defaultValue={view.days} inputMode="numeric" /> days
        </label>
        <button type="submit" className="secondary">Update list</button>
      </form>
      {totalCount === 0 ? (
        <>
          <p className="kit-state">Nothing to archive right now.</p>
          <p><a href="/?view=archived">See archived tasks →</a></p>
        </>
      ) : (
        <PostForm action="/work/put-away" id="put-away" className="kit-form" data-kit-form="tasks-put-away" data-kit-step-up="">
          <input type="hidden" name="digest" value={view.digest} />
          <input type="hidden" name="days" value={String(view.days)} />
          {view.groups.map(group => (
            <fieldset key={group.rule} className="put-away-group" data-tidy-group={group.rule}>
              <legend>{group.label}<span className="count">{group.items.length}</span></legend>
              <ul>
                {group.items.map(item => (
                  <li key={item.taskId}>
                    <label className="put-away-item" data-tidy-task={item.taskId}>
                      <input type="checkbox" name="task" value={item.taskId} defaultChecked />
                      <span className="put-away-title">{item.title}</span>
                      <span className="put-away-why">{item.reason}</span>
                      <span className="put-away-id">
                        {item.taskId}
                        {item.repoName !== null && ` · ${item.repoName}`}
                        {item.versionsCount > 1 && ` · ${item.versionsCount} versions`}
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
            </fieldset>
          ))}
          <div className="kit-proof" data-kit-proof=""><StepUpField proof="tasks-put-away" value={password} onChange={setPassword} /></div>
          <div className="kit-save-bar" data-kit-save-bar="">
            <span className="kit-save-state" aria-live="polite" data-kit-state="">{totalCount} {totalCount === 1 ? "task" : "tasks"} selected</span>
            <button type="submit" className="kit-save">Archive selected</button>
          </div>
        </PostForm>
      )}
    </div>
  );
}

// Keep the form mounted until we can show the complete review or open a filed task.
function isTaskReview(reply: Record<string, unknown>): reply is BrowserFastStartView | BrowserImportTaskView {
  if (typeof reply.title !== "string" || typeof reply.repo !== "string") return false;
  if (reply.kind === "import-task") {
    return typeof reply.name === "string" && typeof reply.url === "string" && typeof reply.body === "string"
      && (reply.head === null || typeof reply.head === "string");
  }
  return reply.kind === "fast-start" && typeof reply.preview === "string" && reply.preview !== ""
    && typeof reply.digest === "string" && reply.digest !== "" && Array.isArray(reply.terms) && reply.terms.length > 0
    && reply.terms.every(row => Array.isArray(row) && row.length === 2 && row.every(word => typeof word === "string"));
}

export function NewTaskView({ view }: { view: BrowserNewTaskView }) {
  const csrf = useContext(FormToken);
  // A Home request stays in the originating tab and sign-in. Never put the words into a URL
  // or fill a different project's form after the project selection changes.
  const [home] = useBrowserState(() => null, () => {
    if (window.location.hash !== "#home" || view.text) return null;
    const project = new URLSearchParams(window.location.search).get("project");
    if (project !== null && project !== view.chosenProject) return null;
    const text = askDraft(csrf, project);
    return text && text.length <= 200 ? { project, text } : null;
  });
  const [title, setTitle] = useState(view.text);
  useEffect(() => { if (home) setTitle(home.text); }, [home]);
  const editTitle = (value: string) => {
    setTitle(value);
    if (home) keepAskDraft(csrf, home.project, value);
  };
  const [planOn, setPlanOn] = useState(view.planOn);
  const [permissionMode, setPermissionMode] = useState<string>(view.permissionMode);
  const chosenName = view.projects.find(p => p.value === view.chosenProject)?.label ?? "your project";
  const [problem, setProblem] = useState(view.problem);
  const [filing, setFiling] = useState(false);
  const [review, setReview] = useState<{ view: BrowserFastStartView | BrowserImportTaskView; key: string } | null>(null);
  const [created, setCreated] = useState<{ href: string; problem: string } | null>(null);
  const pending = useRef(false);
  const submission = useRef<{ fields: string; key: string } | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (problem) formRef.current?.querySelector<HTMLElement>('[role="alert"]')?.scrollIntoView?.({ block: "center" });
  }, [problem, filing]);
  const label = problem ? "Retry" : "File task";
  const file = async (form: HTMLFormElement) => {
    if (pending.current) return;
    pending.current = true;
    setFiling(true);
    setProblem(null);
    try {
      const body = new URLSearchParams();
      new FormData(form).forEach((value, key) => body.append(key, String(value)));
      const fields = JSON.stringify([...body].filter(([name]) => name !== "csrf"));
      if (submission.current?.fields !== fields) {
        const key = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
        submission.current = { fields, key };
      }
      body.set("filing-key", submission.current.key);
      const response = await fetch("/tasks/add", {
        method: "POST", body, mode: "same-origin", redirect: "error", signal: AbortSignal.timeout(ACT_TIMEOUT_MS),
        headers: keyed({ accept: "application/json", "x-toolroll-act": "file-task" }),
      });
      // A refusal can come back as the console's HTML page (a restart, a signed-out session): show its own words.
      const json = (response.headers.get("content-type") ?? "").includes("application/json");
      const reply: Record<string, unknown> = json ? await response.json()
        : { outcome: "refused", words: new DOMParser().parseFromString(await response.text(), "text/html")
          .querySelector(".problem, [role=alert], .k-notice")?.textContent?.trim() ?? "" };
      if (!form.isConnected) return;
      if (response.ok && reply.outcome === "filed" && typeof reply.task === "string" && reply.task) {
        if (home && askDraft(csrf, home.project) === title) keepAskDraft(csrf, home.project, "");
        const href = `/t/${encodeURIComponent(reply.task)}`;
        if (typeof reply.problem === "string" && reply.problem) setCreated({ href, problem: reply.problem });
        else window.location.assign(href);
        return;
      }
      if (response.ok && isTaskReview(reply)) {
        setReview({ view: reply, key: submission.current.key });
        return;
      }
      const said = typeof reply.words === "string" && reply.words.trim() ? reply.words
        : typeof reply.message === "string" && reply.message.trim() ? reply.message : "";
      if (response.ok || !said) throw new Error();
      setProblem(said);
    } catch {
      setProblem("Filing wasn’t confirmed. You can retry safely.");
    }
    pending.current = false;
    setFiling(false);
  };

  if (review?.view.kind === "fast-start") return <FastStartView view={review.view} filingKey={review.key} />;
  if (review?.view.kind === "import-task") return <ImportTaskView view={review.view} filingKey={review.key} />;
  if (created) return <KDoc><KNotice>{created.problem}</KNotice><KLinkButton href={created.href} label="Open task" /></KDoc>;

  return (
    <div data-kit-page="">
      <KPhoneHeader title="New task" back="/" />
      <KDoc>
        <KDocHeader
          title="New task"
          back={["/", "Work"]}
          meta={view.solo ? "Small changes build when you press Build. Anything bigger waits for your yes." : "Nothing is built until you approve its plan."}
          same
        />
        <PostForm action="/tasks/add" className="k-form k-dock-send" id="nt-form" ref={formRef} inert={filing} aria-busy={filing}
          onSubmit={event => { event.preventDefault(); void file(event.currentTarget); }}>
          <input type="hidden" name="planning-policy" value="choice" />
          {view.projectRevision !== null && <input type="hidden" name="projectRevision" value={String(view.projectRevision)} />}
          {view.fromTemplate && <KNote>Filled in from a template. Change anything; it still waits for your approval.</KNote>}
          {view.typedProject && (
            <>
              <KField label="Project folder" hint="No projects yet: name the folder of a git repository.">
                {({ id }) => (
                  <KInput id={id} name="repo" defaultValue={view.chosenProject} required placeholder="/path/to/repository" autoCapitalize="none" spellCheck={false} />
                )}
              </KField>
              <KNote><a className="k-link" href="/projects?return=%2Ftasks%2Fnew">Add a project</a> to choose it here next time.</KNote>
            </>
          )}
          <KComposer
            id="nt"
            name="title"
            label="What should change?"
            placeholder="What should change? One or two sentences is enough."
            value={title}
            onChange={editTitle}
            onSend={() => {}}
            submit
            gate={false}
            sendLabel={filing ? "Filing…" : label}
            rows={4}
            maxRows={10}
            maxLength={200}
            error={problem}
            before={
              <>
                {!view.typedProject && <KSelect id="nt-project" name="repo" aria-label="Project" defaultValue={view.chosenProject} sm items={view.projects.map(p => [p.value, p.label] as const)} />}
                <label className="k-tchip">
                  <input id="nt-plan" type="checkbox" name="plan-first" value="1" checked={planOn} onChange={e => setPlanOn(e.target.checked)} />
                  <span>Read code before planning</span>
                </label>
              </>
            }
            note={planOn ? "The agent reads the code and asks you anything unclear, then writes the plan." : "The agent writes the plan straight from your words. Faster for small, obvious changes."}
          />
          <KDisclose summary="More options" open={view.optionsUsed}>
            <div className="k-form">
              <KField label="From an issue or PR (optional)" hint="A github.com link in this project. Its text becomes the plan, and you approve it.">
                {({ id }) => <KInput id={id} name="from" defaultValue={view.fromLink} placeholder="https://github.com/…" autoCapitalize="none" spellCheck={false} inputMode="url" />}
              </KField>
              <KField label="Checks">
                {({ id }) => <KSelect id={id} name="quality-mode" wide defaultValue={view.quality} items={[["default", "Default checks"], ["strict", "Strict (release)"]]} />}
              </KField>
              {view.candidates.length > 0 && (
                <KField label="Starts">
                  {({ id }) => (
                    <KSelect id={id} name="after" wide defaultValue={view.after} items={[["", "Right away"], ...view.candidates.map(c => [c.id, `After ${c.id}: ${c.title}`] as const)]} />
                  )}
                </KField>
              )}
              <KField label="Goal (optional)" hint="With requirements below, an unchanged plan can be approved automatically.">
                {({ id }) => <KTextarea id={id} name="goal" rows={2} defaultValue={view.goal} placeholder="What success looks like" />}
              </KField>
              <KField label="Acceptance" hint="Needed with a goal. One per line: statement | evidence,kinds | how">
                {({ id }) => <KTextarea id={id} name="acceptance" rows={2} defaultValue={view.acceptance} placeholder="Requests over the limit return 429 | check" />}
              </KField>
              <KField label="Not this (optional)">
                {({ id }) => <KInput id={id} name="not" defaultValue={view.not} />}
              </KField>
              <KField label="Likely touches (optional)" hint="Paths, separated by commas.">
                {({ id }) => <KInput id={id} name="touches" defaultValue={view.touches} />}
              </KField>
              <div className="k-checks">
                <label><input type="checkbox" name="scout" value="1" defaultChecked={view.scout} />Research only: a read-only report, no code changes</label>
              </div>
              <KField label="Task id (optional)">
                {({ id }) => <KInput id={id} name="id" defaultValue={view.taskId} placeholder="Made from the request" />}
              </KField>
              <div className="k-field">
                <span className="k-label">Agent permissions</span>
                <KRadios
                  name="permission-mode"
                  legend="Agent permissions"
                  current={permissionMode}
                  onChange={setPermissionMode}
                  items={[
                    { value: "auto", label: "Auto", text: "Asks before risky actions." },
                    { value: "bypassPermissions", label: "Full access", text: "Never asks and can change files anywhere on this computer. Trusted repositories only." },
                  ]}
                />
                <p className="k-hint">From Settings. You can still change it on the plan before you approve.</p>
              </div>
            </div>
          </KDisclose>
        </PostForm>

        {view.suggestions.length > 0 && (
          <section className="k-ideas-wrap" aria-label={`Ideas for ${chosenName}`}>
            <p className="k-note">Ideas for {chosenName}</p>
            <div className="k-ideas">
              {view.suggestions.map(s => (
                <a key={s.label} className="k-btn k-btn-outline k-idea" href={s.href} onClick={e => { e.preventDefault(); if (!pending.current) editTitle(s.draft); }}>{s.label}</a>
              ))}
            </div>
          </section>
        )}
        <KNote>Work you do often? <a className="k-link" href="/recipes">Use a saved recipe</a>.</KNote>
      </KDoc>
      <KDock><KButton variant="primary" type="submit" form="nt-form" label={label} disabled={filing} busy={filing && "Filing…"} /></KDock>
    </div>
  );
}

export function FastStartView({ view, filingKey }: { view: BrowserFastStartView; filingKey?: string }) {
  return (
    <div data-kit-page="">
      <KPhoneHeader title="Build this?" back="/tasks/new" />
      <KDoc>
        <KDocHeader title="Build this?" back={["/tasks/new", "New task"]} meta="Build approves exactly these terms." same />
        <KFacts
          rows={view.terms.map(([label, words]) => [
            label,
            <>{words.split("\n").map((line, i) => <div key={i}>{line}</div>)}</>,
          ] as const)}
        />
        <KActs>
          <PostForm action="/tasks/fast" className="k-form" id="fast-build">
            <input type="hidden" name="preview" value={view.preview} />
            <input type="hidden" name="digest" value={view.digest} />
            <KButton variant="primary" type="submit" label="Build" />
          </PostForm>
          <PostForm action="/tasks/add" className="k-form">
            <input type="hidden" name="plain" value="1" />
            {filingKey && <input type="hidden" name="filing-key" value={filingKey} />}
            <input type="hidden" name="title" value={view.title} />
            <input type="hidden" name="repo" value={view.repo} />
            <input type="hidden" name="planning-policy" value="choice" />
            <input type="hidden" name="plan-first" value="1" />
            <KButton type="submit" label="Plan it first" />
          </PostForm>
        </KActs>
      </KDoc>
    </div>
  );
}

export function ImportTaskView({ view, filingKey }: { view: BrowserImportTaskView; filingKey?: string }) {
  return (
    <div data-kit-page="">
      <KPhoneHeader title={view.name} back="/tasks/new" />
      <KDoc>
        <KDocHeader title={view.name} back={["/tasks/new", "New task"]} meta="Written outside Toolroll. You'll approve its plan before anything builds." same />
        <blockquote className="k-quote">
          <p><strong>{view.title}</strong></p>
          <p className="k-pre">{view.body === "" ? "No description." : view.body}</p>
        </blockquote>
        <PostForm action="/tasks/add" className="k-form">
          <input type="hidden" name="from" value={view.url} />
          <input type="hidden" name="repo" value={view.repo} />
          <input type="hidden" name="title" value={view.title} />
          {view.head !== null && <input type="hidden" name="from-head" value={view.head} />}
          <input type="hidden" name="from-read" value="1" />
          {filingKey && <input type="hidden" name="filing-key" value={filingKey} />}
          <KButton variant="primary" type="submit" label="Add task" />
        </PostForm>
      </KDoc>
    </div>
  );
}

export function RunView({ view, csrf, result }: { view: BrowserRunView; csrf: string; result?: ResultSlot }) {
  const [commentPath, setCommentPath] = useState("");
  const [commentLine, setCommentLine] = useState("");
  const [liveTranscript, setLiveTranscript] = useState<string | null>(null);

  useEffect(() => {
    if (!view.running || !view.peekable || view.provider !== "claude") return;
    let disposed = false;
    let offset = 0;
    let inKey = false;
    let keyTail = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      if (disposed) return;
      try {
        const res = await fetch(`/r/${view.runId}?fragment=transcript&from=${offset}&inkey=${inKey ? "1" : "0"}&ktail=${encodeURIComponent(keyTail)}`, {
          headers: { accept: "application/json" }, credentials: "same-origin", cache: "no-store",
        });
        if (res.ok) {
          const data = await res.json() as { text?: string; nextOffset?: number; inKey?: boolean; keyTail?: string; final?: boolean };
          if (typeof data.text === "string" && data.text !== "") {
            setLiveTranscript(prev => (prev ?? "") + data.text);
          }
          if (typeof data.nextOffset === "number") offset = data.nextOffset;
          if (typeof data.inKey === "boolean") inKey = data.inKey;
          if (typeof data.keyTail === "string") keyTail = data.keyTail;
          if (!data.final && !disposed) timer = setTimeout(poll, 2000);
        }
      } catch {
        if (!disposed) timer = setTimeout(poll, 4000);
      }
    };
    void poll();
    return () => { disposed = true; clearTimeout(timer); };
  }, [view.runId, view.running, view.peekable, view.provider]);

  const editorToggleForm = view.editorToggle !== null && csrf !== "" && (
    <PostForm action="/session/editor-links" className="h-inline">
      <input type="hidden" name="return" value={`/r/${view.runId}`} />
      <input type="hidden" name="on" value={view.editorToggle.on ? "0" : "1"} />
      <KButton sm variant="ghost" type="submit" label={view.editorToggle.on ? "Stop opening files in VS Code here" : "Open files in VS Code from this device"} />
      <KNote>Only useful when this browser runs on the machine that holds the worktrees.</KNote>
    </PostForm>
  );

  return (
    <div className="h-page" data-kit-page="">
      <KPhoneHeader title={view.title} back={view.taskHref} />
      <KDoc>
        <KDocHeader
          title={view.title}
          back={[view.taskHref, "Task"]}
          meta={
            <>
              Task <a className="k-mono k-link" href={view.taskHref}>{view.taskId}</a>
              {view.startedAt !== null && <> · started <time dateTime={view.startedAt} title={whenTitle(view.startedAt)}>{threadWhen(view.startedAt)}</time></>}
            </>
          }
        />
        <section className="k-sec">
          <h3>Summary</h3>
          <div id="run-facts">
            <KFacts
              rows={view.facts.map(f => [
                f.label,
                f.href !== undefined ? <a className="k-link" href={f.href}>{f.value}</a>
                  : f.mono ? <span className="k-mono">{f.value}</span> : f.value,
              ] as const)}
            />
          </div>
        </section>

        {view.reasonDetail != null && (
          <section className="k-sec" id="run-reason-detail">
            <h3>Error details</h3>
            <pre className="k-mono">{view.reasonDetail}</pre>
          </section>
        )}

        {view.running && (
          <section className="k-sec">
            <h3>What the agent is saying</h3>
            {!view.peekable ? (
              <KNote>The live transcript is off. Start serve with <span className="k-mono">--runner &lt;name&gt;</span> naming this machine's worker, and it appears here.</KNote>
            ) : view.provider !== "claude" ? (
              <KNote>The live transcript needs the claude harness for now; this build runs on {view.provider}.</KNote>
            ) : (
              <pre id="live-transcript" className="k-mono h-pre h-live">{liveTranscript ?? ""}</pre>
            )}
          </section>
        )}

        {view.selectedResult !== null && result !== undefined ? (
          <>
            <div className="h-panel">{result(view.selectedResult, csrf, false)}</div>
            {editorToggleForm}
          </>
        ) : (
          <>
            {view.handoff !== null && (
              <section className="k-sec">
                <h3>Result</h3>
                <p className="h-read">{view.handoff.conclusion}</p>
                {view.handoff.changes.length > 0 && <div className="h-list"><p className="k-note">Completed</p><ul>{view.handoff.changes.map((c, i) => <li key={i}>{c}</li>)}</ul></div>}
                {view.handoff.verification.length > 0 && <div className="h-list"><p className="k-note">Checks the agent reported</p><ul>{view.handoff.verification.map((c, i) => <li key={i}>{c}</li>)}</ul></div>}
                {view.handoff.followUps.length > 0 && <div className="h-list"><p className="k-note">Follow-up</p><ul>{view.handoff.followUps.map((c, i) => <li key={i}>{c}</li>)}</ul></div>}
              </section>
            )}

            {view.proofBundle !== null && (
              <section className="k-sec">
                <h3>Checks</h3>
                <p>{view.proofBundle.summary}</p>
                <KFacts rows={view.proofBundle.checks.map(c => [c.label, c.value] as const)} />
              </section>
            )}

            {view.terminalDiff !== null && (
              <section className="k-sec">
                <h3>Changes</h3>
                {view.terminalDiff.problem !== null ? <KNotice>{view.terminalDiff.problem}</KNotice> : (
                  <>
                    <ul className="h-files">
                      {view.terminalDiff.files.map(f => (
                        <li key={f.path}>
                          {f.editorHref !== null ? <a className="k-mono k-link" href={f.editorHref}>{f.path}</a> : <span className="k-mono">{f.path}</span>}
                          {f.added !== null && f.removed !== null && <span className="k-num k-muted">+{f.added} −{f.removed}</span>}
                        </li>
                      ))}
                    </ul>
                    {view.terminalDiff.patchText !== null && (
                      <KDisclose summary="Diff">
                        <pre className="k-mono">{view.terminalDiff.patchText}</pre>
                        {view.terminalDiff.truncated && <KNote>Diff truncated.</KNote>}
                      </KDisclose>
                    )}
                    <p><a className="k-link" href={view.terminalDiff.downloadHref} download>Download patch</a></p>
                  </>
                )}
              </section>
            )}

            {(view.comments.length > 0 || view.canComment) && (
              <section className="k-sec">
                <h3>Review and revise</h3>
                <KNote>Annotate the diff above. When the batch is ready, create one scoped revision task from it.</KNote>
                {view.comments.length > 0 && (
                  <ul className="h-notes diff-comments">
                    {view.comments.map(c => (
                      <li key={c.id} className="diff-comment">
                        <span className="k-num k-muted"><time dateTime={c.createdAt}>{threadWhen(c.createdAt)}</time></span>
                        <span>
                          <b>{c.author}</b>{" "}
                          {c.path !== null && (
                            c.editorHref !== null
                              ? <a className="k-mono k-link" href={c.editorHref}>{c.path}{c.line === null ? "" : `:${c.line}`}</a>
                              : <span className="k-mono">{c.path}{c.line === null ? "" : `:${c.line}`}</span>
                          )}{" "}
                          {c.note}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
                {view.canComment && (
                  <PostForm action={`/r/${view.runId}/comment`} className="h-form" id="comment-form">
                    <div className="h-pair">
                      <KField label="File">
                        {({ id }) => <KInput id={id} className="k-mono" name="path" placeholder="Choose a line above" value={commentPath} onChange={e => setCommentPath(e.target.value)} />}
                      </KField>
                      <KField label="Line">
                        {({ id }) => <KInput id={id} name="line" placeholder="—" inputMode="numeric" value={commentLine} onChange={e => setCommentLine(e.target.value)} />}
                      </KField>
                    </div>
                    <KField label="Change requested" hint="Up to 2000 characters">
                      {({ id }) => <KTextarea id={id} name="note" rows={2} maxLength={2000} placeholder="What should change, and why" autoFocus={view.noted} />}
                    </KField>
                    <KActs><KButton sm type="submit" label="Add annotation" /></KActs>
                  </PostForm>
                )}
                {view.revisionSeal !== null && (
                  <PostForm action={`/r/${view.runId}/revise`} className="revision-from-comments">
                    <input type="hidden" name="batch" value={view.revisionSeal.batch} />
                    <input type="hidden" name="source" value={view.revisionSeal.source} />
                    <input type="hidden" name="request" value={view.revisionSeal.request} />
                    <KSlots
                      status={<h2>{plural(view.comments.length, "annotation")} ready</h2>}
                      text="Creates one revision carrying this exact batch. You review its scope before anything builds."
                      acts={<KButton variant="primary" type="submit" label="Create revision from annotations" />}
                      terms="Nothing builds until its scope is approved."
                    />
                  </PostForm>
                )}
                {editorToggleForm}
              </section>
            )}

            {view.ciRepairPr !== null && csrf !== "" && (
              <section className="k-sec">
                <h3>Checks are failing on pull request #{view.ciRepairPr}</h3>
                <KNote>Seen by the pull request watcher. Drafting a repair makes one unapproved task; you approve its scope before anything builds.</KNote>
                <PostForm action={`/r/${view.runId}/draft-repair`} className="h-inline">
                  <KButton sm type="submit" label="Draft a repair task" />
                </PostForm>
              </section>
            )}
          </>
        )}

        {view.artifacts.length > 0 && (
          <section className="k-sec">
            <h3>Saved files</h3>
            <ul className="h-files">
              {view.artifacts.map(a => (
                <li key={a.id}>
                  <a className="k-link" href={`/r/${view.runId}/evidence/${a.id}`}>{a.kindWords}</a>
                  <span className="k-num k-muted">{a.truncated ? `${humanBytes(a.bytesStored)} of ${humanBytes(a.bytesOriginal)} · partial` : humanBytes(a.bytesStored)}</span>
                </li>
              ))}
            </ul>
          </section>
        )}

        {(view.notes.length > 0 || view.canNote) && (
          <section className="k-sec">
            <h3>Notes</h3>
            {view.notes.length === 0 ? <KNote>No notes yet. A note stays with this attempt for whoever reads it next.</KNote> : (
              <ul className="h-notes">
                {view.notes.map(n => (
                  <li key={n.id}>
                    <span className="k-num k-muted"><time dateTime={n.createdAt}>{threadWhen(n.createdAt)}</time></span>
                    <span><b>{n.author}</b> {n.note}</span>
                  </li>
                ))}
              </ul>
            )}
            {view.canNote && (
              <PostForm action={`/r/${view.runId}/note`} className="h-addnote">
                <label className="k-sr" htmlFor="run-note">Add a note</label>
                <KInput id="run-note" name="note" placeholder="A note for whoever reads this attempt next" autoComplete="off" />
                <KButton sm type="submit" label="Add note" />
              </PostForm>
            )}
          </section>
        )}
      </KDoc>
    </div>
  );
}

export function DecisionView({ view }: { view: BrowserDecisionView }) {
  const initialChoice = view.draft?.choice !== null && view.draft?.choice !== undefined && view.options.some(o => o.id === view.draft!.choice)
    ? view.draft.choice
    : view.recommendation;
  const [choice, setChoice] = useState(initialChoice);
  const back: readonly [string, string] = view.returnTo === null ? ["/", "Home"] : [view.returnTo, "Back to the chat"];
  const open = view.state !== "answered";
  const answering = open && view.supersededReason === null;
  const irreversible = view.options.filter(o => !o.reversible);

  return (
    <div className="h-page" data-kit-page="">
      <KPhoneHeader title={view.projectName ?? "Question"} back={back[0]} />
      <KDoc>
        <KDocHeader
          title={view.taskTitle}
          back={back}
          meta={
            <>
              {view.projectName !== null && `${view.projectName} · `}
              <span className="k-mono">{view.taskId}</span>
              {view.runWords !== null && ` · ${view.runWords}`} asked <time dateTime={view.createdAt}>{threadWhen(view.createdAt)}</time>
              {view.deadline !== null && open && <> · answer by <time dateTime={view.deadline}>{threadWhen(view.deadline)}</time></>}
            </>
          }
          same
        />
        {view.supersededReason !== null ? (
          <KSlots
            status={<><KChip word="Closed" /><h2>{view.question}</h2></>}
            text={view.supersededReason}
            acts={<KLinkButton href={`/t/${encodeURIComponent(view.taskId)}`} label="Open task" />}
            terms="Nothing waits on this question now."
          />
        ) : !open ? (
          (() => {
            const chosen = view.options.find(o => o.id === view.choice);
            return (
              <KSlots
                status={<><KChip word="Answered" tone="done" /><h2>{view.question}</h2></>}
                text={
                  <>
                    {chosen?.label ?? view.choice ?? ""} · by {view.answeredBy ?? "someone"}
                    {view.answeredAt !== null && <> at <time dateTime={view.answeredAt}>{threadWhen(view.answeredAt)}</time></>}
                    {view.note !== null && ` · “${view.note}”`}
                  </>
                }
                acts={<KLinkButton href={`/t/${encodeURIComponent(view.taskId)}`} label="Open task" />}
                terms={chosen?.consequence ?? ""}
              />
            );
          })()
        ) : (
          <PostForm action={`/d/${view.id}/answer`} className="h-question" id="answer-form">
            {view.returnTo !== null && <input type="hidden" name="return" value={view.returnTo} />}
            <KSlots
              wait
              status={<><KChip word="Needs you" tone="needs" /><h2>{view.question}</h2></>}
              text={view.recap}
              body={
                <>
                  <KRadios
                    name="choice"
                    legend="Choose one"
                    current={choice}
                    onChange={setChoice}
                    items={view.options.map(o => ({
                      value: o.id,
                      label: o.label,
                      text: o.consequence,
                      tag: (
                        <>
                          {o.id === view.recommendation && <KChip word="Recommended" dot={false} />}
                          {!o.reversible && <KChip word="Can't be undone" tone="failed" dot={false} />}
                        </>
                      ),
                    }))}
                  />
                  <div className="k-field">
                    <label className="k-label" htmlFor="answer-note">Note for the agent <span className="k-muted">(optional)</span></label>
                    <KTextarea id="answer-note" name="note" rows={2} maxLength={2000} placeholder="Anything it should know with your answer" defaultValue={view.draft?.note ?? ""} />
                  </div>
                  {irreversible.length > 0 && (
                    <label className="h-check">
                      <input type="checkbox" name="confirm" value="yes" />
                      <span>I understand {irreversible.length === 1 ? `“${irreversible[0]!.label}” can't be undone` : "the options marked so can't be undone"}.</span>
                    </label>
                  )}
                </>
              }
              acts={<KButton variant="primary" type="submit" docked label="Answer" />}
              terms={`Answering needs no password.${view.overdue ? " The answer was due; the build still waits for it." : ""}`}
              err={view.refusal === null ? undefined : `${sentenceCase(view.refusal)}. Nothing changed.`}
            />
          </PostForm>
        )}

        {view.artifacts.length > 0 && (
          <section className="k-sec">
            <h3>What the agent looked at</h3>
            <ul className="h-files">
              {view.artifacts.map(a => (
                <li key={a.id}>
                  <a className="k-link" href={`/d/${view.id}/evidence/${a.id}`}>{a.kindWords}</a>
                  <span className="k-num k-muted">{humanBytes(a.bytesStored)}{a.truncated ? " · partial" : ""}</span>
                </li>
              ))}
            </ul>
          </section>
        )}

        {open && view.runWords !== null && view.runId !== null && (
          <section className="k-sec">
            <h3>Where it stopped</h3>
            <p className="h-read k-muted">{sentenceCase(view.runWords)} asked this and holds its work until you answer. <a className="k-link" href={`/r/${view.runId}?record=1`}>See the attempt</a></p>
          </section>
        )}
      </KDoc>
      {answering && <KDock><KButton variant="primary" type="submit" form="answer-form" label="Answer" /></KDock>}
    </div>
  );
}

export function EvidenceView({ view }: { view: BrowserEvidenceView }) {
  const { pack } = view;
  const taskHref = `/t/${encodeURIComponent(pack.task.id)}`;
  const jsonHref = `${taskHref}/evidence?format=json`;

  return (
    <div className="h-page" data-kit-page="" data-evidence-pack={pack.task.id}>
      <KPhoneHeader title="Full record" back={taskHref} />
      <KDoc>
        <KDocHeader
          title="Full record"
          back={[taskHref, "Task"]}
          meta={<>{pack.task.title}{pack.task.project !== null && ` · ${pack.task.project}`} · <span className="k-mono">{pack.task.id}</span></>}
          right={
            <span className="k-acts h-tools">
              <KLinkButton sm href={jsonHref} download label="Download JSON" />
              <KButton sm variant="ghost" label="Print" onClick={() => window.print()} />
            </span>
          }
        />
        <p className="k-note h-lead">Read-only. Everything below is sealed in the audit log; nothing here can be changed.</p>
        <EvidenceRecordParts pack={pack} />
        <div className="h-phone-tools"><KLinkButton href={jsonHref} download label="Download JSON" /></div>
      </KDoc>
    </div>
  );
}

const stripControls = (text: string) => text.replace(/[\x00-\x1f\x7f\u202a-\u202e]/g, "");

function fromBase64Url(input: string): Uint8Array<ArrayBuffer> {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
  const raw = atob(padded);
  const buf = new ArrayBuffer(raw.length);
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function toBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function ReleaseSheetView({ view }: { view: BrowserReleaseSheetView }) {
  const csrf = useContext(FormToken);
  const [goOnPassword, setGoOnPassword] = useState("");
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [phoneBusy, setPhoneBusy] = useState(false);
  const [passkeyError, setPasskeyError] = useState<string | null>(null);
  const [phoneNotice, setPhoneNotice] = useState<string | null>(null);
  const taskHref = `/t/${encodeURIComponent(view.taskId)}`;
  const title = `Release ${view.packageVersion}`;
  const releaseTerms = view.terms.filter(t => t.key.startsWith("release.") || t.key.startsWith("releaseCheck."));
  const scopeTerms = view.terms.filter(t => !t.key.startsWith("release.") && !t.key.startsWith("releaseCheck."));

  const approveWithPasskey = async () => {
    setPasskeyError(null);
    setPhoneNotice(null);
    if (typeof navigator === "undefined" || typeof navigator.credentials?.get !== "function" || typeof PublicKeyCredential === "undefined") {
      setPasskeyError("This browser doesn't support passkeys here. Use Approve on your iPhone instead.");
      return;
    }
    setPasskeyBusy(true);
    try {
      const challengeRes = await fetch(`${taskHref}/release/passkey/challenge`, {
        method: "POST",
        credentials: "same-origin",
        headers: keyed({ "content-type": "application/x-www-form-urlencoded", accept: "application/json" }),
        body: new URLSearchParams({ csrf, digest: view.digest }).toString(),
      });
      const challengeData = (await challengeRes.json()) as {
        ok?: boolean;
        error?: string;
        challenge?: string;
        rpId?: string;
        deviceId?: string;
        digest?: string;
        allowCredentials?: Array<{ id: string; type: "public-key" }>;
      };
      if (!challengeRes.ok || !challengeData.ok || !challengeData.challenge || !challengeData.rpId || !challengeData.deviceId) {
        setPasskeyError(challengeData.error ?? "Couldn't start passkey confirmation.");
        return;
      }
      const cred = await navigator.credentials.get({
        publicKey: {
          challenge: fromBase64Url(challengeData.challenge),
          rpId: challengeData.rpId,
          userVerification: "required",
          allowCredentials: (challengeData.allowCredentials ?? []).map(c => ({
            id: fromBase64Url(c.id),
            type: "public-key" as const,
          })),
        },
      });
      if (cred === null || cred.type !== "public-key") {
        setPasskeyError("Passkey confirmation was cancelled.");
        return;
      }
      const pkCred = cred as PublicKeyCredential;
      const assertionResp = pkCred.response as AuthenticatorAssertionResponse;
      const userHandle = assertionResp.userHandle === null ? "" : toBase64Url(assertionResp.userHandle);
      const passkeyPayload = JSON.stringify({
        deviceId: challengeData.deviceId,
        challenge: challengeData.challenge,
        assertion: {
          credentialId: toBase64Url(pkCred.rawId),
          authenticatorData: toBase64Url(assertionResp.authenticatorData),
          clientDataJSON: toBase64Url(assertionResp.clientDataJSON),
          signature: toBase64Url(assertionResp.signature),
          userHandle,
        },
      });
      const approveRes = await fetch(`${taskHref}/approve`, {
        method: "POST",
        credentials: "same-origin",
        redirect: "follow",
        headers: keyed({ "content-type": "application/x-www-form-urlencoded" }),
        body: new URLSearchParams({
          csrf,
          nonce: view.nonce,
          digest: view.digest,
          sheet: "release",
          passkey: passkeyPayload,
        }).toString(),
      });
      if (approveRes.ok) {
        window.location.assign(approveRes.url || window.location.href);
        return;
      }
      setPasskeyError("Release approval was refused. Reload and try again.");
    } catch (error) {
      if (error instanceof DOMException && error.name === "NotAllowedError") {
        setPasskeyError("Passkey confirmation was cancelled.");
      } else {
        setPasskeyError("Passkey confirmation couldn't finish. Try again or approve on your iPhone.");
      }
    } finally {
      setPasskeyBusy(false);
    }
  };

  const pushToPhone = async () => {
    setPasskeyError(null);
    setPhoneNotice(null);
    setPhoneBusy(true);
    try {
      const res = await fetch(`${taskHref}/release/push-phone`, {
        method: "POST",
        credentials: "same-origin",
        headers: keyed({ "content-type": "application/x-www-form-urlencoded", accept: "application/json" }),
        body: new URLSearchParams({ csrf, digest: view.digest }).toString(),
      });
      const data = (await res.json()) as { ok?: boolean; message?: string; error?: string };
      if (res.ok && data.ok) {
        setPhoneNotice(data.message ?? "Sent a release approval prompt to your iPhone.");
      } else {
        setPasskeyError(data.error ?? "Couldn't send the release approval prompt to your iPhone.");
      }
    } catch {
      setPasskeyError("Couldn't reach Toolroll to notify your iPhone.");
    } finally {
      setPhoneBusy(false);
    }
  };

  const summaryBlock = (
    <>
      {view.accessWarning !== null && <KNotice>{view.accessWarning}</KNotice>}
      <KFacts
        rows={[
          ["Commit", <><code className="k-mono" title={view.approvedSha}>{view.approvedSha.slice(0, 7)}</code> · <code className="k-mono">{view.branch}</code></>],
          ["Check", view.checkKind],
          ["On approve", `Runs the release check on ${view.approvedSha.slice(0, 7)}, then deploys, merges, tags and publishes once GitHub CI and the check pass.`],
          ["Later commits", view.carries ? "Later commits that only change tests, docs or the changelog carry this approval." : "Every later commit asks again."],
        ]}
      />
    </>
  );

  let statusEl = <><KChip word="Needs you" tone="needs" /><h2>Ready for your approval</h2></>;
  let textEl = view.ciWords;
  let actsEl: ReactElement | null = null;
  let termsText = "";
  let wait = true;

  if (view.approved !== null) {
    wait = false;
    statusEl = <><KChip word="Approved" tone="done" /><h2>Release approved</h2></>;
    textEl = `Approved by ${view.approved.by}. ${view.ciWords}`;
    actsEl = <KLinkButton variant="outline" href={taskHref} label="Open the task" />;
  } else if (view.refusal !== null) {
    wait = false;
    statusEl = <><KChip word="Can't approve" tone="failed" /><h2>Can't approve this release now</h2></>;
    textEl = view.refusal;
    actsEl = <KLinkButton variant="outline" href={taskHref} label="Open the task" />;
  } else if (view.local !== null) {
    textEl = `${view.ciWords} Releases need a full sign-in on this computer.`;
    actsEl = <KLinkButton variant="primary" href={view.local.href} label={view.local.action} />;
    termsText = view.local.message;
  } else {
    termsText = "Requires your live passkey, on your iPhone. Passwords and browser sessions can't approve a release.";
    actsEl = view.nonce === "" ? null : (
      <PostForm
        action={`${taskHref}/approve`}
        className="k-form"
        data-release-approve={view.digest}
        onSubmit={event => {
          event.preventDefault();
          void approveWithPasskey();
        }}
      >
        <input type="hidden" name="nonce" value={view.nonce} />
        <input type="hidden" name="digest" value={view.digest} />
        <input type="hidden" name="sheet" value="release" />
        {passkeyError !== null && <KNotice>{passkeyError}</KNotice>}
        {phoneNotice !== null && <KInfoLine>{phoneNotice}</KInfoLine>}
        <KActs>
          {/* Your passkeys belong to Toolroll's own domain (the iPhone app's), so a browser elsewhere can't use them:
              the phone is the approval there, and this browser's passkey shows only where it can work. */}
          <KButton
            variant={browserPasskeyWorks() ? "outline" : "primary"}
            type="button"
            label="Approve on your iPhone"
            busy={phoneBusy ? "Sending…" : false}
            disabled={phoneBusy}
            onClick={() => void pushToPhone()}
            data-release-phone-push=""
          />
          {browserPasskeyWorks() && (
            <KButton
              variant="primary"
              type="submit"
              label="Approve with passkey here"
              busy={passkeyBusy ? "Waiting for passkey…" : false}
              disabled={passkeyBusy}
              data-release-passkey-approve=""
            />
          )}
        </KActs>
      </PostForm>
    );
  }

  return (
    <div data-kit-page="" data-release-sheet={view.taskId}>
      <KDoc>
        <KDocHeader title={title} back={[taskHref, "Task"]} meta={`${view.projectName} · pull request #${view.pr}`} />
        {view.problem !== null && <KNotice>{view.problem}</KNotice>}
        <KSlots wait={wait} status={statusEl} text={textEl} body={summaryBlock} acts={actsEl} terms={termsText} />
        {view.stopped !== null && (
          <section className="k-sec" data-release-stopped="">
            <KInfoLine>
              The release isn't running (it stopped at {view.stopped.step}).
            </KInfoLine>
            <PostForm action="/release/start" className="k-form" data-release-start-form="">
              {view.repo !== undefined && <input type="hidden" name="repo" value={view.repo} />}
              <input type="hidden" name="branch" value={view.branch} />
              <KActs>
                <KButton sm variant="outline" type="submit" label="Start release" />
              </KActs>
            </PostForm>
          </section>
        )}
        {view.held !== null && (
          <section className="k-sec" data-release-held="">
            <h3>Held after its merge</h3>
            <KNote>{view.held}.</KNote>
            <PostForm action={`${taskHref}/release/go-on`} className="k-form">
              <StepUpField proof="monitoring" value={goOnPassword} onChange={setGoOnPassword} label="Your password" />
              <KButton variant="primary" type="submit" label="Let it go on" />
            </PostForm>
          </section>
        )}
        {view.changes.commits === null ? (
          <KNote>
            {view.changes.baselineUnreadable
              ? "What changed couldn't be read: the last verified release's commit can't be read."
              : `What changed couldn't be read${view.changes.why === undefined ? "" : ` (${view.changes.why})`}. See pull request #${view.pr} on GitHub.`}
          </KNote>
        ) : (
          <KDisclose
            summary={`What changed: ${plural(view.changes.commits.length, "commit")}`}
            open={view.changes.commits.length > 0 && view.changes.commits.length <= 5}
          >
            <KNote>
              {view.changes.baseline === null
                ? `Pull request #${view.pr}'s commits`
                : `Since the last verified release (${view.changes.baseline.slice(0, 7)})`}
            </KNote>
            {view.changes.commits.length === 0 ? <KNote>No commits.</KNote> : (
              <ul className="k-list">
                {view.changes.commits.map(c => (
                  <li key={c.sha}><code className="k-mono">{c.sha.slice(0, 7)}</code> {stripControls(c.subject)}</li>
                ))}
              </ul>
            )}
          </KDisclose>
        )}
        <KDisclose summary={`Every term (${view.terms.length})`}>
          {releaseTerms.length > 0 && (
            <>
              <h3>Release</h3>
              <KFacts rows={releaseTerms.map(t => [t.label, <span className="k-mono">{t.value}</span>] as const)} />
            </>
          )}
          {scopeTerms.length > 0 && (
            <>
              <h3>Underlying scope &amp; settings</h3>
              <KFacts rows={scopeTerms.map(t => [t.label, <span className="k-mono">{t.value}</span>] as const)} />
            </>
          )}
        </KDisclose>
      </KDoc>
    </div>
  );
}

export function TaskResumeView({ view }: { view: BrowserTaskResumeView }) {
  return (
    <div data-kit-page="">
      <h1>Resume build #{view.run}?</h1>
      <PostForm action={`/t/${encodeURIComponent(view.taskId)}/resume`} className="card resume-form">
        <input type="hidden" name="return" value={view.returnTo} />
        <input type="hidden" name="nonce" value={view.nonceValue} />
        <input type="hidden" name="run" value={String(view.run)} />
        <p className="resume-target"><strong>{view.taskTitle}</strong></p>
        <p className="row">It continues from the saved work{view.committed ? " and its commit" : ""}. Resuming approves nothing new.</p>
        {view.blocked !== null && <p className="row problem-words">{view.blocked}</p>}
        <ReauthProof kind="step-up" field="token">
          {/* Uncontrolled: a password typed before the page hydrates is kept (a controlled "" would wipe it). */}
          <label>Your password<input type="password" name="token" autoComplete="current-password" /></label>
        </ReauthProof>
        <button type="submit">Resume</button>
      </PostForm>
    </div>
  );
}

export function QueueOrderView({ view }: { view: BrowserQueueOrderView }) {
  const csrf = useContext(FormToken);
  const [dragging, setDragging] = useState<string | null>(null);
  const [moveError, setMoveError] = useState<Record<string, string>>({});

  const moveTask = async (task: string, column: string, before: string) => {
    const body = new URLSearchParams({
      respond: "fragment", csrf, projectRevision: String(view.projectRevision),
      queueRevision: String(view.queueRevision), task, column, before,
    });
    try {
      const res = await fetch("/queue/move", {
        method: "POST",
        headers: keyed({ "content-type": "application/x-www-form-urlencoded" }),
        body: body.toString(),
        credentials: "same-origin",
      });
      if (res.ok) { window.location.reload(); return; }
      if (res.status === 409) {
        const text = await res.text();
        setMoveError(prev => ({ ...prev, [task]: text }));
      }
    } catch { /* reload on next interaction */ }
  };

  const columns = [
    { key: "anyone", title: "shared queue", runner: null as string | null, empty: "nothing waiting — every task is reserved or running", worker: null },
    ...view.workers.map(w => ({ key: w.name, title: `${w.name}${w.retired ? " (retired)" : ""}`, runner: w.name, empty: "nothing queued — this builder takes from the shared queue", worker: w })),
  ];

  return (
    <div data-kit-page="">
      <h1>Order the queue</h1>
      <p className="meta board-view">
        <a href="/?view=board">Board</a> · <strong>order</strong>{" "}
        <span className="meta">— drag to reorder, or onto a builder to keep it for that builder</span>
      </p>
      <div className="lanes" data-queue-revision={view.queueRevision}>
        {columns.map(col => {
          const rows = view.tasks.filter(t => t.assignedRunner === col.runner);
          return (
            <section
              key={col.key}
              className="lane queue-column"
              data-column={col.key}
              onDragOver={e => { if (dragging !== null) e.preventDefault(); }}
              onDrop={e => {
                e.preventDefault();
                if (dragging !== null) { const t = dragging; setDragging(null); void moveTask(t, col.key, ""); }
              }}
            >
              <h2>{col.title}</h2>
              {col.worker === null ? (
                <p className="meta">Workers take from here when their column is empty — top card first</p>
              ) : col.worker.retired ? (
                <p className="meta">This builder is retired — drag these elsewhere, or register the name again</p>
              ) : (
                <>
                  <p className="meta mono">{col.worker.building} building in this project · unattended capacity {col.worker.capacity}</p>
                  <PostForm action="/queue/note" className="row">
                    <input type="hidden" name="projectRevision" value={String(view.projectRevision)} />
                    <input type="hidden" name="runner" value={col.worker.name} />
                    <input type="text" name="note" defaultValue={col.worker.note ?? ""} placeholder="what this worker is working through" aria-label="column note" maxLength={200} />
                    <button type="submit">Save</button>
                  </PostForm>
                  <p className="meta">Takes from the shared queue when this column is empty</p>
                </>
              )}
              {rows.length === 0 ? <p className="meta lane-empty">{col.empty}</p> : rows.map((one, idx) => (
                <div
                  key={one.id}
                  className="card queue-card"
                  data-task={one.id}
                  data-taken={one.taken ? "1" : "0"}
                  draggable={!one.taken}
                  onDragStart={() => { if (!one.taken) setDragging(one.id); }}
                  onDragEnd={() => setDragging(null)}
                  onDrop={e => {
                    e.stopPropagation();
                    e.preventDefault();
                    if (dragging !== null && dragging !== one.id && !one.taken) {
                      const t = dragging; setDragging(null);
                      void moveTask(t, col.key, one.id);
                    }
                  }}
                >
                  <p className="row">
                    <a href={`/t/${encodeURIComponent(one.id)}`}>{one.title}</a>{" "}
                    <span className="badge">{one.taken ? "Starting — a builder has it" : col.key === "anyone" ? "Queued" : `Reserved for ${col.key}`}</span>
                    {one.dispatch !== null && <a className="badge" href={`/t/${encodeURIComponent(one.id)}`} title={one.dispatch.summary}>{one.dispatch.headline}</a>}
                  </p>
                  {idx === 0 && col.key === "anyone" && view.allWorkersBusy && !one.taken && (
                    <p className="meta">Every builder has work kept for it — this waits until a column empties</p>
                  )}
                  <p className="row meta">
                    <span className="mono">{one.id}</span>
                    {!one.taken && (
                      <>
                        <PostForm action="/queue/move" className="inline">
                          <input type="hidden" name="projectRevision" value={String(view.projectRevision)} />
                          <input type="hidden" name="queueRevision" value={String(view.queueRevision)} />
                          <input type="hidden" name="task" value={one.id} />
                          <input type="hidden" name="column" value={col.key} />
                          <input type="hidden" name="before" value="__front__" />
                          <button type="submit" className="icon-button" aria-label="move to the front">↑</button>
                        </PostForm>
                        <PostForm action="/queue/move" className="inline">
                          <input type="hidden" name="projectRevision" value={String(view.projectRevision)} />
                          <input type="hidden" name="queueRevision" value={String(view.queueRevision)} />
                          <input type="hidden" name="task" value={one.id} />
                          <select name="column" aria-label="reserve for" defaultValue={col.key}>
                            <option value="anyone">anyone</option>
                            {view.workers.filter(w => !w.retired).map(w => <option key={w.name} value={w.name}>{w.name}</option>)}
                          </select>
                          <button type="submit">Move</button>
                        </PostForm>
                      </>
                    )}
                  </p>
                  {moveError[one.id] !== undefined && <p className="problem queue-problem" role="alert">{moveError[one.id]}</p>}
                </div>
              ))}
            </section>
          );
        })}
      </div>
    </div>
  );
}

export function TaskLandView({ view }: { view: BrowserTaskLandView }) {
  return (
    <div data-kit-page="">
      <h1>{view.title}</h1>
      {view.lines.map((line, i) => <p key={i}>{line}</p>)}
      {view.dirtyFiles && view.dirtyFiles.length > 0 && (
        <ul>
          {view.dirtyFiles.slice(0, 20).map((file, i) => <li key={i} className="k-mono">{file}</li>)}
        </ul>
      )}
      {view.unresolved !== undefined ? (
        <>
          <KFacts
            rows={[
              ["Branch", <code className="k-mono">{view.unresolved.branch}</code>],
              ["Previous commit", <code className="k-mono">{view.unresolved.old.slice(0, 7)}</code>],
              ["Landing commit", <code className="k-mono">{view.unresolved.commit.slice(0, 7)}</code>],
            ]}
          />
          <PostForm action={view.action}>
            {view.into !== "" && <input type="hidden" name="into" value={view.into} />}
            {/* The exact landing this page showed: a stale or different one is refused, never acted on. */}
            <input type="hidden" name="intent" value={String(view.unresolved.intentId)} />
            <input type="hidden" name="intent-commit" value={view.unresolved.commit} />
            <input type="hidden" name="intent-old" value={view.unresolved.old} />
            <KActs>
              <KButton variant="primary" type="submit" name="resolve" value="complete" label="Finish landing" />
              <KButton variant="outline" type="submit" name="resolve" value="rollback" label="Restore branch" />
              <KButton variant="ghost" type="submit" name="resolve" value="dismiss" label="Clear notice" />
              <KLinkButton variant="ghost" href={view.cancelHref} label="Cancel" />
            </KActs>
          </PostForm>
        </>
      ) : (
        <PostForm action={view.action}>
          <input type="hidden" name="key" value={view.key} />
          {view.into !== "" && <input type="hidden" name="into" value={view.into} />}
          {view.undo && <input type="hidden" name="undo" value="1" />}
          {view.whenClean && <input type="hidden" name="when-clean" value="1" />}
          <KActs>
            <KButton variant="primary" type="submit" label={view.submitLabel} />
            {view.openPrHref && <KLinkButton variant="outline" href={view.openPrHref} label="Open PR" />}
            <KLinkButton variant="ghost" href={view.cancelHref} label="Cancel" />
          </KActs>
        </PostForm>
      )}
    </div>
  );
}

export function TaskHistoryProblemView({ view, csrf, result }: { view: BrowserTaskHistoryProblemView; csrf: string; result?: ResultSlot }) {
  return (
    <div data-kit-page="">
      <h1>{view.title}</h1>
      <p>{view.state}</p>
      <p className="problem" data-history-problem="">{view.problem}</p>
      {view.result !== null && result !== undefined && (
        <section className="task-result-tab" id="task-result" aria-label="Result" data-result-task={view.result.selected.taskId}>
          {result(view.result.selected, csrf, view.result.current)}
        </section>
      )}
    </div>
  );
}

const DEMO_SUGGESTIONS = ["Fix the flaky refund test", "Rewrite the empty Payouts page", "Put the new invoice view behind a flag"];

function DemoDiffLines({ diff }: { diff: string }) {
  return (
    <>
      {diff.replace(/\n$/, "").split("\n").map((line, i) => {
        const kind = line.startsWith("diff --git") || line.startsWith("new file") ? "file"
          : line.startsWith("+++") || line.startsWith("---") ? "meta"
          : line.startsWith("@@") ? "hunk"
          : line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "ctx";
        return <span key={i} className={`demo-diff-${kind}`}>{line || " "}</span>;
      })}
    </>
  );
}

function DemoResultCard({ exchange, result }: { exchange: BrowserDemoExchange; result: BrowserDemoResultView | null }) {
  if (result === null) {
    return <section className="card demo-result"><p className="meta">This result's saved evidence is unavailable.</p></section>;
  }
  const passed = result.checks.status === "passed";
  const headline = exchange.state === "complete" ? "Complete" : exchange.state === "sent-back" ? "Building" : passed ? "Ready" : "Failed";
  return (
    <section className="card demo-result" id={`demo-${exchange.id}-work`} aria-label="Result">
      <p className="demo-state">
        <span className={`badge${headline === "Complete" ? " demo-complete" : headline === "Ready" ? " demo-ready" : ""}`} data-headline={headline}>{headline}</span>
        <span className="meta">{exchange.plan.project}</span>
      </p>
      <h2>{exchange.plan.title}</h2>
      <p>{exchange.plan.conclusion}</p>
      <p className="meta">
        {result.files} {result.files === 1 ? "file" : "files"} changed · +{result.additions} −{result.deletions} ·{" "}
        <span className={passed ? "demo-pass" : "demo-fail"}>{result.checks.detail}</span>
      </p>
      {exchange.state === "ready" ? (
        <div className="demo-actions">
          <PostForm action={`/chat/demo/${exchange.id}/complete`}>
            <button type="submit" className="demo-primary">Complete</button>
          </PostForm>
          <details className="demo-more">
            <summary>Request changes</summary>
            <PostForm action={`/chat/demo/${exchange.id}/revise`}>
              <label htmlFor={`demo-revise-${exchange.id}`}>What should change?</label>
              <textarea id={`demo-revise-${exchange.id}`} name="note" rows={2} maxLength={500} required />
              <button type="submit">Send back</button>
            </PostForm>
          </details>
        </div>
      ) : (
        <p className="meta"><a href={result.taskHref}>Open the task</a></p>
      )}
      {result.diff !== null && (
        <details className="demo-evidence" open={exchange.state === "ready" || undefined}>
          <summary>Changes</summary>
          <pre className="demo-diff"><DemoDiffLines diff={result.diff} /></pre>
        </details>
      )}
      {result.checkLog !== null && (
        <details className="demo-evidence">
          <summary>Check log</summary>
          <pre className="demo-log">{result.checkLog}</pre>
        </details>
      )}
      {result.screenshot !== null && (
        <details className="demo-evidence">
          <summary>Screenshot</summary>
          <figure><img src={result.screenshot.href} alt={result.screenshot.caption} width={960} height={600} /><figcaption className="meta">{result.screenshot.caption}</figcaption></figure>
        </details>
      )}
    </section>
  );
}

export function DemoChatView({ view }: { view: BrowserDemoChatView }) {
  const working = view.exchanges.some(e => e.state === "working");
  const formRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    if (!working) return;
    const timer = setInterval(() => { window.location.reload(); }, 1000);
    return () => clearInterval(timer);
  }, [working]);

  const onComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.currentTarget.value.trim() !== "") {
      e.preventDefault();
      formRef.current?.requestSubmit();
    }
  };

  return (
    <div className={`demo-chat${view.exchanges.length === 0 ? " demo-chat--empty" : ""}`}>
      {view.problem !== null && <p className="problem" role="alert">{view.problem}</p>}
      <div id="demo-thread" className="demo-thread" aria-live="polite" data-version={view.version} data-working={working ? "1" : "0"}>
        {view.exchanges.length === 0 ? (
          <section className="demo-hint" aria-label="Get started">
            <h2 className="demo-hint-title">What should we work on?</h2>
            <p className="demo-hint-sub">Ask for something, like “fix the flaky refund test”, or start from one of these.</p>
            <PostForm action="/chat/demo/ask" className="demo-suggestions">
              {DEMO_SUGGESTIONS.map(s => <button key={s} type="submit" name="message" value={s}>{s}</button>)}
            </PostForm>
          </section>
        ) : view.exchanges.map(ex => {
          const stages = [["planning", "Planning"], ["building", "Building"], ["checking", "Running checks"]] as const;
          const at = Math.max(0, stages.findIndex(([k]) => k === ex.stage));
          const goal = ex.note === null ? ex.plan.goal : `${ex.plan.goal} Also: ${ex.note}`;
          return (
            <article key={ex.id} className="demo-turn" id={`demo-${ex.id}`}>
              <div className="demo-said demo-you"><p>{ex.asked}</p></div>
              <div className="demo-said demo-lead"><p className="demo-who"><span className="demo-avatar" aria-hidden="true">T</span>Toolroll</p><p>{ex.reply}</p></div>
              <section className="card demo-plan" aria-label="Plan">
                <p className="demo-kicker">Plan · {ex.plan.project}</p>
                <h2>{ex.plan.title}</h2>
                <p>{goal}</p>
                <h3>Boundaries</h3>
                <ul>{ex.plan.boundaries.map((b, i) => <li key={i}>{b}</li>)}</ul>
                <h3>Checks</h3>
                <ul>{ex.plan.checks.map((c, i) => <li key={i}>{c}</li>)}</ul>
                {ex.state === "proposed" ? (
                  <div className="demo-actions">
                    <PostForm action={`/chat/demo/${ex.id}/approve`} className="approve-form"><button type="submit">Approve</button></PostForm>
                    <details className="demo-more">
                      <summary>Change it</summary>
                      <PostForm action={`/chat/demo/${ex.id}/change`}>
                        <label htmlFor={`demo-change-${ex.id}`}>What should change?</label>
                        <textarea id={`demo-change-${ex.id}`} name="note" rows={2} maxLength={500} required />
                        <button type="submit">Update plan</button>
                      </PostForm>
                    </details>
                  </div>
                ) : <p className="meta">{ex.state === "replaced" ? "Replaced by the updated plan below." : "Approved."}</p>}
              </section>
              {ex.state === "working" && (
                <section className="card demo-build" id={`demo-${ex.id}-work`} aria-label="Build" aria-busy="true">
                  <p className="demo-kicker">{ex.plan.project}</p>
                  <h2>{stages[at]![1]}…</h2>
                  <ol className="demo-steps">
                    {stages.map(([, label], idx) => (
                      <li key={label} className={idx < at ? "done" : idx === at ? "now" : ""} aria-current={idx === at ? "step" : undefined}>{label}</li>
                    ))}
                  </ol>
                  {ex.progress !== null && <p className="meta demo-progress">{ex.progress}</p>}
                </section>
              )}
              {(ex.state === "ready" || ex.state === "complete" || ex.state === "sent-back") && (
                <DemoResultCard exchange={ex} result={view.results[ex.id] ?? null} />
              )}
              {ex.state === "complete" && (
                <>
                  <div className="demo-said demo-lead">
                    <p className="demo-who"><span className="demo-avatar" aria-hidden="true">T</span>Toolroll</p>
                    <p>Done. That's the whole loop: ask, approve, Ready, Complete. Ask for something else whenever you like.</p>
                  </div>
                  <section className="card demo-handoff" data-demo-handoff="" aria-label="Your own project">
                    <h2>Now try it on your own project</h2>
                    <p>In your repository's folder, run:</p>
                    <pre className="demo-command"><code>{view.startCommand}</code></pre>
                    <p className="meta">It opens in that terminal. Press w there to open it in the browser.</p>
                  </section>
                </>
              )}
            </article>
          );
        })}
      </div>
      <PostForm ref={formRef} action="/chat/demo/ask" className="demo-composer">
        <label htmlFor="demo-message" className="so-sr-only">Ask for a change</label>
        <div className="demo-composer-card">
          <textarea id="demo-message" name="message" rows={1} maxLength={500} placeholder="Ask for a change" required aria-describedby="demo-composer-hint" onKeyDown={onComposerKeyDown} />
          <div className="demo-composer-bar">
            <span id="demo-composer-hint">Enter to send · Shift + Enter for a new line</span>
            <button type="submit" className="demo-primary demo-send" aria-label="Send">Send</button>
          </div>
        </div>
      </PostForm>
    </div>
  );
}

export function ChatFallbackView({ view }: { view: BrowserChatFallbackView }) {
  const [askToken, setAskToken] = useState("");
  const [fileToken, setFileToken] = useState("");

  if (view.disabledState !== null) {
    const d = view.disabledState;
    return (
      <div data-kit-page="">
        {view.problem !== null && <div className="problem">{view.problem}</div>}
        {!(d.code === "unconfigured" && d.firstRunShown) && (
          d.code === "demo" ? (
            <div className="card" id="latest">
              <p><strong>Chat isn’t available in demo mode</strong></p>
              <p className="meta">Demo data never contacts an external model. Start Toolroll with a real project to use chat: <code>{view.startCommand}</code> in your repository.</p>
            </div>
          ) : d.code === "unconfigured" ? (
            <div className="card" id="latest" data-lead-off="">
              <p><strong>The lead is off.</strong></p>
              <p className="meta">{d.canManage ? <>Turn it on in <a href="/settings/lead">Settings → Lead</a>.</> : "An approver can turn it on."}</p>
            </div>
          ) : d.code === "unpriced" || d.code === "no-key" ? (
            <div className="card" id="latest">
              <p><strong>The lead can’t run yet.</strong></p>
              <p className="meta">{d.why}{d.canManage && <> · <a href="/settings/lead">Settings → Lead</a></>}</p>
            </div>
          ) : (
            <div className="card" id="latest"><p><strong>Chat is off.</strong></p><p className="meta">{d.why}</p></div>
          )
        )}
      </div>
    );
  }

  return (
    <div data-kit-page="">
      {view.problem !== null && <div className="problem">{view.problem}</div>}
      {!view.canManage && (
        <div className="card chat-readonly">
          <strong>Read-only view</strong>
          <p className="meta">An approver can start the unified conversation and confirm its proposed actions. You can still open every live card and project board here.</p>
        </div>
      )}
      {view.canManage && view.mint !== null && (
        <div className="card mate-mint" id="latest">
          <p><strong>Start a conversation</strong></p>
          <PostForm action="/chat/mate/mint">
            <input type="hidden" name="return" value={view.mint.returnTo} />
            <div className="mate-terms">
              {view.mint.subscription ? (
                <span className="meta">Uses your {view.mint.providerLabel} membership · no dollar limit · {view.dailyTurns > 0 ? "daily turn limits apply" : "no daily limit"}</span>
              ) : (
                <label>Spend up to <span className="inline-field">$<input type="text" name="ceiling-usd" inputMode="decimal" defaultValue="5" style={{ width: "5rem" }} /></span> <span className="meta">(weekly chat ceiling {view.mint.weeklyCeilingWords} still applies)</span></label>
              )}
            </div>
            <input type="hidden" name="follow" value="no" />
            <label className="arm"><input type="checkbox" name="follow" value="yes" defaultChecked={view.mint.follow} /> Let the lead follow crew updates</label>
            <KButton variant="primary" type="submit" label="Start chat" />
          </PostForm>
        </div>
      )}
      {view.canManage && view.coordinatorProposals.map(p => (
        <CoordinatorProposalCard key={p.card.id} proposal={p} />
      ))}
      <details className="chat-limits">
        <summary>Model &amp; limits<span className="meta">{view.subscription ? "membership" : view.provider}</span></summary>
        <div className="chat-budget">
          <span className="mono">{view.provider} · {view.model}</span>
          <span>{view.dailyTurns > 0 ? `${view.turnsToday} / ${view.dailyTurns} turns today` : `${view.turnsToday} turns today · no daily limit`}</span>
          {view.subscription ? <span>membership login · no dollar limit</span> : <span>this week {view.weeklySpentWords} of {view.weeklyCeilingWords}</span>}
        </div>
      </details>
      {view.latched.map(t => (
        <div key={t.id} className="problem">
          <strong>Chat is paused.</strong> An earlier reply stopped before its cost was known; it may have cost up to {t.reservedWords}.{" "}
          <a href={`/chat/ack/${t.id}`}>Confirm that cost</a> to turn chat back on.
        </div>
      ))}
      {view.pending !== null ? (
        <>
          <div className="card"><p><strong>Thinking…</strong> {view.pending.details}</p></div>
          <p className="meta"><a href="/chat">refresh now</a></p>
        </>
      ) : (
        <>
          {view.lastTurn !== null && (
            <div className="card" id="latest">
              {view.lastTurn.staticError !== null ? <p className="meta">{view.lastTurn.staticError}</p> : (
                <>
                  {view.lastTurn.reply !== null && <p style={{ whiteSpace: "pre-wrap" }}>{view.lastTurn.reply}</p>}
                  {view.lastTurn.proposalsDiscarded && <p className="meta">A draft block in this answer was malformed and was discarded whole</p>}
                </>
              )}
            </div>
          )}
          {view.candidates.map(c => (
            <div key={c.key} className="card">
              <p><strong>{c.title}</strong> <span className="badge">Draft {c.kind}</span></p>
              <p className="meta">Drafted by the model from fleet context — nothing is filed; drafts do not survive a restart</p>
              <p style={{ whiteSpace: "pre-wrap" }}>{c.goal}</p>
              {c.outOfScope !== null && <p className="meta">Not: {c.outOfScope}</p>}
              {c.touches.length > 0 && <p className="meta">Touches: {c.touches.join(", ")}</p>}
              <p className="meta">Repo: <span className="mono">{c.repoName}</span></p>
              <PostForm action={`/chat/file/${c.key}`} className="inline">
                <StepUpField proof="mode-sign" value={fileToken} onChange={setFileToken} label="Your password" />
                <KButton type="submit" label="File unapproved" />
              </PostForm>
            </div>
          ))}
          {!view.subscription && view.canManage && (
            <>
              <h2>Ask</h2>
              <PostForm action="/chat" className="card">
                <label>Message<textarea name="message" rows={3} maxLength={2000} /></label>
                <StepUpField proof="mode-sign" value={askToken} onChange={setAskToken} label="Your password" hint="every message — chat spends" />
                <KButton variant="primary" type="submit" label="Ask" />
              </PostForm>
            </>
          )}
          {view.canManage && <p className="meta" id="chat-settings"><a href="/settings/lead">Chat settings</a> · provider, model and limits</p>}
          {view.recentTurns.length > 0 && (
            <details className="chat-turn-history">
              <summary>Conversation activity <span className="meta">{view.recentTurns.length} recent turns</span></summary>
              {view.recentTurns.map(t => (
                <p key={t.id} className="row">
                  <span className="mono">#{t.id}</span> {t.state}{t.failureReason !== null && ` · ${t.failureReason}`}{" "}
                  <span className="right meta">{t.tokensIn ?? "–"} in / {t.tokensOut ?? "–"} out · {t.costWords}</span>
                </p>
              ))}
            </details>
          )}
        </>
      )}
    </div>
  );
}

export function ActionReviewView({ view }: { view: BrowserActionReviewView }) {
  const csrf = useContext(FormToken);
  const [token, setToken] = useState("");

  if (view.mode === "outcome") {
    return (
      <div data-kit-page="">
        <h1>{view.title}</h1>
        <p>{view.said}</p>
        <a className="button-link" href={view.destination}>{view.linkLabel}</a>
      </div>
    );
  }
  if (view.mode === "team-proposal") {
    return (
      <div data-kit-page="">
        <p><a href={view.backHref}>Back to conversation</a></p>
        <ActionCards cards={[view.card]} csrf={csrf} onChanged={() => window.location.reload()} />
      </div>
    );
  }
  if (view.mode === "chat-ack") {
    return (
      <div data-kit-page="">
        <h1>Unknown spend</h1>
        <div className="card">
          <p>Turn <span className="mono">#{view.turnId}</span> on <span className="mono">{view.provider} · {view.model}</span> may have started before it failed ({view.failureReason}), and its cost could not be measured.</p>
          {view.replyChargeWords === null ? (
            <p><strong>Acknowledging charges the reserved worst case, {view.reservedWords}, to the ledger and re-enables chat on this credential.</strong></p>
          ) : (
            <p><strong>This lead reply's worst case, {view.replyChargeWords}, has already been counted against its conversation. Acknowledging adds nothing more and re-enables chat on this credential.</strong></p>
          )}
          <p className="meta">Check the provider's own usage dashboard if you want the exact figure first; the ledger keeps whichever is known.</p>
          <PostForm action={`/chat/ack/${view.turnId}`}>
            <input type="hidden" name="nonce" value={view.nonce} />
            <StepUpField proof="mode-sign" value={token} onChange={setToken} label="Your password" />
            <KButton variant="primary" type="submit" label="Accept the charge — re-enable chat" />
          </PostForm>
        </div>
      </div>
    );
  }
  return (
    <section className="shared-action" data-kit-page="">
      <h1>{view.title}</h1>
      {view.evidenceRunId !== null && <a href={`/r/${view.evidenceRunId}`}>Inspect this result</a>}
      {view.terms.map((t, i) => <p key={i} style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{t}</p>)}
      <PostForm action={`/chat/proposal/${view.proposalId}/confirm`}>
        <input type="hidden" name="return" value="/chat" />
        <input type="hidden" name="nonce" value={view.nonce} />
        <label className="arm"><input type="checkbox" name="confirm" value="yes" required />I confirm this exact action</label>
        {view.passwordMode === "local-refusal" && view.localRefusal !== undefined ? (
          <p className="approval-password-note">{view.localRefusal.message} <a href={view.localRefusal.href}>{view.localRefusal.action}</a></p>
        ) : view.passwordMode === "remembered" ? (
          <ReauthProof kind="step-up" field="token">
            <label>Your password<input type="password" name="token" autoComplete="current-password" /></label>
            {view.freshSince != null && (
              <p className="approval-password-note" data-approval-fresh="">
                Your password from <time dateTime={view.freshSince}>{threadWhen(view.freshSince)}</time> is remembered on this computer — leave this blank to approve with it, or type it again.
              </p>
            )}
          </ReauthProof>
        ) : view.passwordMode === "required" && (
          <StepUpField proof="mode-sign" value={token} onChange={setToken} label="Your password" />
        )}
        <KButton variant="primary" type="submit" label={view.label} />
      </PostForm>
    </section>
  );
}

export function SweepView({ view }: { view: BrowserSweepView }) {
  return (
    <div data-kit-page="">
      <h1>{view.title}</h1>
      {view.said !== null && <p role="status">{view.said}</p>}
      <p className="meta">{view.line} · at most {view.maxParallel} at once · each item is its own task in its own worktree</p>
      <table className="sweep-table">
        <thead><tr><th>#</th><th>Item</th><th>State</th><th>Verdict</th><th /></tr></thead>
        <tbody>
          {view.rows.map(r => (
            <tr key={r.ordinal} data-sweep-row={r.ordinal}>
              <td>{r.ordinal + 1}</td>
              <td><a href={`/t/${encodeURIComponent(r.task)}`}>{r.label}</a></td>
              <td><span className="chip">{r.stateLabel}</span></td>
              <td>{r.verdict === null ? <span className="meta">—</span> : <><strong>{r.verdict.verdict}</strong> <span className="meta">{r.verdict.why}</span></>}</td>
              <td>{r.resultTaskId !== null && <a href={`/t/${encodeURIComponent(r.resultTaskId)}`}>Result →</a>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {view.cancel !== null && (
        <details className="card">
          <summary>Cancel the rest ({view.cancel.openCount})</summary>
          <PostForm action={`/sweeps/${view.id}/cancel-rest`}>
            <input type="hidden" name="snapshot" value={view.cancel.snapshot} />
            <p>
              Cancels {view.cancel.openCount - view.cancel.runningCount} unfinished{" "}
              {view.cancel.openCount - view.cancel.runningCount === 1 ? "item" : "items"}
              {view.cancel.runningCount > 0 && ` and stops ${view.cancel.runningCount} running ${view.cancel.runningCount === 1 ? "build" : "builds"}`}:{" "}
              {view.cancel.labels.join(", ")}. Finished results stay.
            </p>
            <label className="arm"><input type="checkbox" name="confirm" value="yes" required /> Cancel the rest</label>
            <KButton variant="danger" type="submit" label="Cancel the rest" />
          </PostForm>
        </details>
      )}
    </div>
  );
}

export function WelcomeView({ view }: { view: BrowserWelcomeView }) {
  if (view.gallery) return <div data-kit-page=""><KPageHeader title="Customize the look" />
    <div className="k-doc"><AppearancePicker gallery={view.gallery} firstRun /></div></div>;
  const { notInstalled } = VOCABULARY.status;
  const agentWords: Record<string, string | ReactElement> = {
    "signed-in": "Signed in", "signed-out": "Not signed in", unknown: "Installed", checking: "Checking…",
    "not-installed": <><KIcon small mark={notInstalled} /> {notInstalled.word}</>,
  };
  const useForm = (agentId: string, label: string, primary: boolean, docked = false) => (
    <PostForm action="/settings/lead/on">
      <input type="hidden" name="agent" value={agentId} />
      <input type="hidden" name="return" value="/welcome" />
      <KButton sm={!primary} variant={primary ? "primary" : "outline"} docked={docked} type="submit" label={label} />
    </PostForm>
  );
  const withCode = (text: string) => text.split("`").map((part, i) => i % 2 === 1 ? <code key={i} className="k-mono">{part}</code> : part);

  const agentLead = view.lead === "agent" && view.inventory === "full" ? view.agent.agents.find(a => a.canUse) ?? null : null;
  const working = view.lead === "project" && view.project.notTakingWork;
  const folderLeads = view.lead === "project" && !working;
  const folderLabel = view.project.totalCount === 0 ? "Add a folder" : "Add another folder";
  const taskLeads = view.lead === "task";
  const addFolderHref = "/projects?return=%2Fwelcome";

  let dockEl: ReactElement | null = null;
  if (agentLead !== null) dockEl = useForm(agentLead.id, `Use ${agentLead.name}`, true);
  else if (folderLeads) dockEl = <KLinkButton variant="primary" href={addFolderHref} label={folderLabel} />;
  else if (working) dockEl = <KLinkButton variant="primary" href={view.startBuilderHref} label="Start taking work" />;
  else if (taskLeads) dockEl = <KLinkButton variant="primary" href="/tasks/new" label="Write a task" />;

  return (
    <div data-kit-page="">
      <KPageHeader title="Welcome" />
      <div className="k-doc welcome" data-welcome="">
        <div className="k-hello">
          <h2>Get to your first result.</h2>
          <p>{view.left === 0 ? "Setup is done." : `${plural(view.left, "step")} left.`}</p>
        </div>

        <section className="k-sec welcome-step" id="welcome-agent" data-step="agent" data-done={view.agent.done ? "1" : "0"} aria-labelledby="welcome-agent-h">
          <div className="k-secthead">
            <h3 id="welcome-agent-h">1. Agent</h3>
            {view.agent.done && <KChip word="Done" tone="done" />}
          </div>
          <KNote>The AI coding agent that plans and builds your tasks.</KNote>
          {view.inventory === "full" && (
            <div className="welcome-rows">
              {view.agent.agents.map(a => (
                <div key={a.id} className="k-srec" data-agent={a.id} data-state={a.state}>
                  <div className="k-srec-m">
                    <span className="k-srec-t">{a.name}</span>
                    <span className="k-srec-s">
                      {a.command === null ? agentWords[a.state] : (
                        <>
                          {agentWords[a.state]}. To sign in, run this on the computer running Toolroll:
                          <code className="k-codeline">{a.command}</code>
                        </>
                      )}
                    </span>
                  </div>
                  <div className="k-srec-a">
                    {a.inUse ? <KChip word="In use" dot={false} />
                      : a.canUse && useForm(a.id, "Use this one", agentLead?.id === a.id, agentLead?.id === a.id)}
                  </div>
                </div>
              ))}
              {view.agent.others.map(o => (
                <div key={o.id} className="k-srec" data-agent={o.id} data-state={o.state}>
                  <div className="k-srec-m">
                    <span className="k-srec-t">{o.name}</span>
                    <span className="k-srec-s">
                      {o.state !== "signed-in" && o.signIn !== null ? (
                        <>
                          {agentWords[o.state]}. To sign in, run this on the computer running Toolroll:
                          <code className="k-codeline">{o.signIn}</code>
                        </>
                      ) : o.next !== null ? (
                        <>{agentWords[o.state]}. {withCode(o.next)}</>
                      ) : agentWords[o.state]}
                    </span>
                  </div>
                  {o.inUse && <div className="k-srec-a"><KChip word="In use" dot={false} /></div>}
                </div>
              ))}
            </div>
          )}
          {view.inventory === "summary" ? (
            view.agent.firstTask !== null ? <KNote>Your first task goes to {view.agent.firstTask}.</KNote>
              : <KNote>{view.agent.checking ? "Checking for a signed-in agent on this computer…" : view.agent.noAgentYet}</KNote>
          ) : view.inventory === "full" && (
            view.agent.checking ? <KNote>Checking for a signed-in agent on this computer…</KNote>
              : !view.agent.done ? <KNote>Sign in to one of these, then come back to this page.</KNote>
              : view.agent.buildsWith !== null ? <KNote>Tasks are built with {view.agent.buildsWith}. <a className="k-link" href="/settings/models">Change</a></KNote>
              : view.agent.firstTask !== null && <KNote>Your first task goes to {view.agent.firstTask}.</KNote>
          )}
        </section>

        <section className="k-sec welcome-step" id="welcome-project" data-step="project" data-done={view.project.done ? "1" : "0"} aria-labelledby="welcome-project-h">
          <div className="k-secthead">
            <h3 id="welcome-project-h">2. Project</h3>
            {view.project.done && <KChip word="Done" tone="done" />}
          </div>
          <KNote>
            {view.project.totalCount === 0 ? "A git repository on this computer for agents to work in."
              : view.project.notTakingWork ? `${plural(view.project.totalCount, "project")} added. Tasks can't start yet: this computer isn't taking work for them.`
              : `${plural(view.project.totalCount, "project")} added.`}
          </KNote>
          {view.project.listed.length > 0 && (
            <div className="welcome-rows">
              {view.project.listed.map(p => (
                <div key={p.path} className="k-srec" data-project="">
                  <div className="k-srec-m"><span className="k-srec-t">{p.name}</span><span className="k-srec-s"><span className="k-mono">{p.path}</span></span></div>
                </div>
              ))}
            </div>
          )}
          {view.project.moreCount > 0 && <KNote>And {plural(view.project.moreCount, "more project")} in <a className="k-link" href="/projects">Projects</a>.</KNote>}
          {view.project.problemWords !== null && <KNotice>{view.project.problemWords}</KNotice>}
          <div className="k-acts welcome-acts">
            {view.project.notTakingWork && <KLinkButton sm href={view.startBuilderHref} variant={working ? "primary" : "outline"} {...(working ? { className: "k-docked" } : {})} label="Start taking work" />}
            <KLinkButton sm href={addFolderHref} variant={folderLeads ? "primary" : "outline"} {...(folderLeads ? { className: "k-docked" } : {})} label={folderLabel} />
            {view.canAdd && <KLinkButton sm href="/projects/github" label="From GitHub" />}
            {view.canAdd && view.project.samplePath !== null && (
              <PostForm action="/welcome/sample" className="welcome-form">
                <KButton sm type="submit" label="Try a sample project" />
              </PostForm>
            )}
          </div>
          {view.project.totalCount === 0 && view.canAdd && view.project.samplePath !== null && (
            <KNote>The sample is a tiny repository, made at <span className="k-mono">{view.project.samplePath}</span>.</KNote>
          )}
        </section>

        <section className="k-sec welcome-step" id="welcome-task" data-step="task" data-done={view.task.done ? "1" : "0"} aria-labelledby="welcome-task-h">
          <div className="k-secthead">
            <h3 id="welcome-task-h">3. First task</h3>
            {view.task.waitsForAgent ? <KChip word="Filed" dot={false} /> : view.task.done && <KChip word="Done" tone="done" />}
          </div>
          {view.task.done ? (
            <KNote>
              {view.task.waitsForAgent ? "It starts by itself once an agent is signed in (step 1)."
                : <>Filed. Its plan waits for your approval in <a className="k-link" href="/">Work</a>.</>}
            </KNote>
          ) : !view.task.open ? (
            <KNote>Add a project first.</KNote>
          ) : (
            <>
              <KNote>Describe a change in a sentence or two. Nothing starts until you approve its plan.</KNote>
              {view.task.starters.length > 0 && (
                <div className="k-ideas" aria-label="Ideas to start from" data-starters="">
                  {view.task.starters.map(s => <a key={s.href} className="k-btn k-btn-outline k-idea" href={s.href}>{s.label}</a>)}
                </div>
              )}
              <KActs><KLinkButton sm href="/tasks/new" variant={taskLeads ? "primary" : "outline"} {...(taskLeads ? { className: "k-docked" } : {})} label="Write a task" /></KActs>
            </>
          )}
        </section>
      </div>
      {dockEl !== null && <KDock>{dockEl}</KDock>}
    </div>
  );
}
