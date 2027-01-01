/** Projects on the kit (DESIGN.md): the desk top bar with Add project, then one quiet row per project — the
 * chip only when something waits on you or runs, the row links to the project's page, one action. Add project opens
 * a drawer (a bottom sheet on a phone) with the server's add forms; a clone review a preview minted sits above the
 * list. Opening a project stays the server's POST (the session's project changes there). */
import { useEffect, useRef, useState } from "react";
import type { BrowserCheckingProject, BrowserProjectCloneReview, BrowserProjectRow, BrowserProjectsView } from "../../browser-workspace.js";
import { PostForm, ReauthProof } from "../ui/index.js";
import { KActs, KButton, KChip, KCount, KDock, KEmpty, KFacts, KField, KGroup, KInfoLine, KInput, KLinkButton, KNeedsPanel, KNote, KNotice, KOverlay, KPageHeader, KRow, KSelect, KSlots, KStatus } from "../ui/kit/index.js";
import { threadWhen } from "./when.js";

/** In words people use: today, yesterday, or the date, by the one formatter in the viewer's zone. */
function openedWords(iso: string): string {
  const words = threadWhen(iso);
  if (words === "") return "";
  if (/^\d/.test(words)) return "Opened today";
  if (words.startsWith("Yesterday")) return "Opened yesterday";
  return `Opened ${words}`;
}

/** A long path kept readable on one line: its start and its end, the middle elided, split so the end never clips.
 * Cuts by code point (never half a character); a tiny limit keeps the whole path. */
export function middlePath(path: string, max = 44): { head: string; tail: string } {
  const points = Array.from(path);
  if (max < 8) return { head: path, tail: "" };
  // A path that fits still splits, so when the line is narrower only its start gives way and its end stays.
  if (points.length <= max) { const keep = Math.min(points.length, Math.ceil(max * 0.6)); return { head: points.slice(0, points.length - keep).join(""), tail: points.slice(points.length - keep).join("") }; }
  const tailLength = Math.ceil((max - 1) * 0.6);
  return { head: `${points.slice(0, max - 1 - tailLength).join("")}…`, tail: points.slice(points.length - tailLength).join("") };
}

function OpenForm({ path, destination, label }: { path: string; destination: string; label: string }) {
  return <PostForm action="/projects/open">
    <input type="hidden" name="path" value={path} />
    <input type="hidden" name="return" value={destination} />
    <KButton type="submit" sm label={label} />
  </PostForm>;
}

function Row({ row, returnTo, choosing }: { row: BrowserProjectRow; returnTo: string; choosing: boolean }) {
  const path = middlePath(row.shortPath, 36);
  const when = row.open ? "Open now" : row.openedAt === null ? "" : openedWords(row.openedAt);
  // What waits on you: "2 waiting on you" in the soft ask tone (DESIGN.md "Peek chips"), never a solid chip on every row.
  const chip = row.status === null ? null : row.status === "needs" ? <KChip word={`${row.waiting} waiting on you`} tone="ask" /> : <KStatus status={row.status} />;
  return <KRow href={row.href} chip={chip} title={row.name} wait={row.status === "needs"}
    desc={<span className="k-mono" title={row.path}>{path.head}{path.tail}</span>}
    meta={<>{row.summary !== "" && <span>{row.summary ?? "Not scanned"}</span>}{when !== "" && <span>{when}</span>}</>}
    action={choosing || !row.open
      ? <OpenForm path={row.path} destination={returnTo} label={choosing ? "Choose" : "Open"} />
      : <KLinkButton sm href="/tasks/new" label="New task" />} />;
}

function CheckingRow({ row }: { row: BrowserCheckingProject }) {
  const path = middlePath(row.shortPath, 36);
  return <KRow chip={<KChip word={row.unavailable ? "Unavailable" : "checking…"} dot={false} />} title={row.name}
    desc={<span className="k-mono" title={row.path}>{path.head}{path.tail}</span>} />;
}

function CloneReview({ review }: { review: BrowserProjectCloneReview }) {
  const [password, setPassword] = useState("");
  return <div className="k-doc">
    <KFacts rows={[
      ["Repository", <span className="k-mono">github.com/{review.nameWithOwner}</span>],
      review.createPrivate ? ["Account", review.nameWithOwner.split("/")[0]] : ["Size", review.sizeLabel],
      ["Into", <span className="k-mono">{review.shortTarget}</span>],
    ]} />
    <KSlots
      status={<h2>{review.createPrivate ? "Create private repository" : "Clone " + review.nameWithOwner}</h2>}
      text={review.createPrivate ? <>Toolroll will clone this empty private repository and add it without build permissions.</> : <>Review before anything is downloaded. Clones into <span className="k-mono">{review.shortTarget}</span> and adds it as a project. Large-file (LFS) objects aren’t downloaded.</>}
      acts={<PostForm action="/projects/onboard-confirm" className="k-approve" data-approval-kind="step-up">
        <input type="hidden" name="nonce" value={review.nonce} />
        {review.createPrivate && <input type="hidden" name="create-private" value="1" />}
        {review.large && <div className="k-checks"><label><input type="checkbox" name="big-ok" value="1" required />{review.nameWithOwner} is {review.diskUsageKib === null ? "of unknown size" : review.sizeLabel}. Clone it anyway</label></div>}
        {!review.localOwner && <ReauthProof kind="step-up" field="token"><KField label="Your password">{({ id }) => <KInput id={id} name="token" type="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} />}</KField></ReauthProof>}
        <div className="k-acts"><KButton type="submit" variant="primary" label={review.createPrivate ? "Create and add" : "Clone and add"} /></div>
      </PostForm>}
      terms={review.terms}
      err={review.problem}
    />
  </div>;
}

function AddWays({ add, returnTo }: { add: BrowserProjectsView["add"]; returnTo: string }) {
  const { github, local } = add;
  const [creating, setCreating] = useState(() => github?.enabled === true && github.canCreate === true && typeof window !== "undefined" && window.location.hash === "#new-private");
  return <div className="k-sec">
    {github !== null && <section className="k-sec" aria-labelledby="add-gh">
      <h3 id="add-gh">From GitHub</h3>
      {!github.enabled ? <KNote>{github.why}</KNote> : <>
        <KActs><KLinkButton sm href="/projects/github" label="Choose a GitHub repository" /></KActs>
        <PostForm action="/projects/onboard-preview" className="k-sec">
          {github.canCreate && <div className="k-checks"><label><input type="checkbox" name="create-private" value="1" checked={creating} onChange={event => setCreating(event.currentTarget.checked)} />Create a private repository</label></div>}
          <KField label={creating ? "New repository name" : "Repository name or link"} error={github.linkProblem}>
            {({ id, describedBy, invalid }) => <KInput id={id} name="repo" placeholder={creating ? "my-project" : "owner/name or GitHub URL"} autoComplete="off" spellCheck={false} aria-describedby={describedBy} aria-invalid={invalid || undefined} />}
          </KField>
          {github.roots.length > 1 ? <KField label="Clone into">
            {({ id }) => <KSelect wide id={id} name="root" items={github.roots.map(one => [one.value, one.label])} />}
          </KField> : <input type="hidden" name="root" value="0" />}
          <KActs><KButton sm type="submit" label="Review" /></KActs>
          {github.roots.length === 1 && <KNote>Clones into <span className="k-mono">{github.roots[0]!.label}</span>.</KNote>}
        </PostForm>
      </>}
    </section>}
    <section className="k-sec" aria-labelledby="add-local">
      <h3 id="add-local">From this computer</h3>
      {local.pathProblem !== null && <KNotice>{local.pathProblem}</KNotice>}
      {local.pick ? <KActs><KLinkButton sm href="/projects/pick" label="Browse…" /></KActs>
        : local.browsable ? <KActs><KLinkButton sm href="/projects/browse" label="Choose a folder" /></KActs> : null}
      <PostForm action="/projects/open" className="k-sec">
        <input type="hidden" name="return" value={returnTo} />
        <input type="hidden" name="via" value="path" />
        <KField label="Or enter an exact path" hint={local.outside ? "Add any git repository on this computer — outside your projects folder, Toolroll asks for your password." : "It must be a git repository."}>
          {({ id, describedBy }) => <KInput id={id} name="path" defaultValue={local.pathValue} placeholder="~/code/your-repo" autoComplete="off" spellCheck={false} autoCapitalize="none" aria-describedby={describedBy} aria-invalid={local.pathProblem !== null || undefined} />}
        </KField>
        <KActs><KButton sm type="submit" variant="primary" label="Add and open" /></KActs>
      </PostForm>
    </section>
  </div>;
}

export function ProjectsView({ view }: { view: BrowserProjectsView; csrf: string }) {
  const [trigger, setTrigger] = useState<HTMLElement | null>(null);
  const [adding, setAdding] = useState(false);
  const header = useRef<HTMLSpanElement>(null);
  const blocked = view.blocked ?? [];
  const checking = view.checking ?? [];
  const pending = checking.filter(one => one.unavailable !== true);
  const unavailable = checking.filter(one => one.unavailable === true);
  const empty = view.recent.length === 0 && view.available.length === 0 && blocked.length === 0 && checking.length === 0;
  // A clone review waiting is the screen's one primary; Add project steps back to tinted (and, on a phone, to the
  // header's trailing button, since the dock is the review's).
  const primary = view.add.review === null;
  const open = (event: { currentTarget: HTMLElement }) => { setTrigger(event.currentTarget); setAdding(true); };
  // A refused GitHub link comes back with the drawer open and the reason next to its field.
  useEffect(() => {
    if (!view.add.openOnLoad && window.location.hash !== "#new-private") return;
    setTrigger(header.current?.querySelector("button") ?? null);
    setAdding(true);
  }, [view.add.openOnLoad]);
  return <div className="w-full" data-kit-page>
    <KPageHeader title={view.choosing ? "New task" : "Projects"} {...(view.choosing ? { ctx: "Choose the project it belongs to" } : {})}
      right={<span ref={header}><KButton variant={primary ? "primary" : "tinted"} sm lead="plus" label="Add project" docked={primary} aria-haspopup="dialog" onClick={open} /></span>}
      {...(primary ? {} : { trailing: <KButton variant="ghost" iconOnly="plus" label="Add project" aria-haspopup="dialog" onClick={open} /> })} />
    {(view.problem !== null || view.said !== null) && <div className="px-6 pt-4 phone:px-4">
      {view.problem !== null && <KNotice>{view.problem}</KNotice>}
      {view.said !== null && <KInfoLine>{view.said}</KInfoLine>}
    </div>}
    {view.add.review !== null && <CloneReview review={view.add.review} />}
    {blocked.length > 0 && <div className="px-6 pt-4 phone:px-4">
      <KNeedsPanel items={blocked.map(one => ({
        title: `${one.name} can’t be read`,
        text: one.message,
        ...(one.canAct ? {
          action: <>
            <PostForm action="/projects/retry-access">
              <input type="hidden" name="repo" value={one.path} />
              <input type="hidden" name="action" value="retry" />
              <KButton sm type="submit" label={one.checking ? "Checking…" : "Try again"} />
            </PostForm>
            <PostForm action="/projects/retry-access">
              <input type="hidden" name="repo" value={one.path} />
              <input type="hidden" name="action" value="remove" />
              <KButton sm variant="ghost" type="submit" label="Remove" />
            </PostForm>
          </>,
        } : {}),
      }))} />
    </div>}
    {view.recent.length > 0 && <section aria-label="Projects" data-project-list="">
      <KGroup label="Projects" count={<KCount n={view.recent.length} />} />
      {view.recent.map(row => <Row key={row.path} row={row} returnTo={view.returnTo} choosing={view.choosing} />)}
    </section>}
    {view.available.length > 0 && <section aria-label="Available" data-project-list="">
      <KGroup label="Available" count={<KCount n={view.available.length} />} />
      {view.available.map(row => <Row key={row.path} row={row} returnTo={view.returnTo} choosing={view.choosing} />)}
    </section>}
    {pending.length > 0 && <section aria-label="Checking" data-project-list="">
      <KGroup label="Checking" count={<KCount n={pending.length} />} />
      {pending.map(row => <CheckingRow key={row.path} row={row} />)}
    </section>}
    {unavailable.length > 0 && <section aria-label="Unavailable" data-project-list="">
      <KGroup label="Unavailable" count={<KCount n={unavailable.length} />} />
      {unavailable.map(row => <CheckingRow key={row.path} row={row} />)}
    </section>}
    {empty && primary && <KEmpty title="No projects yet." text="A project is a git repository your agents work in. Add one from GitHub or from a folder on this computer."
      action={<KButton sm label="Add project" lead="plus" aria-haspopup="dialog" onClick={open} />} />}
    {adding && <KOverlay kind="drawer" title="Add project" trigger={trigger} onClose={() => setAdding(false)}>
      <AddWays add={view.add} returnTo={view.returnTo} />
    </KOverlay>}
    {primary && <KDock><KButton variant="primary" lead="plus" label="Add project" aria-haspopup="dialog" onClick={open} /></KDock>}
  </div>;
}
