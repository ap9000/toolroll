/**
 * Canvas Phase 1, slice 2: the browser Pages surface, /pages (list + new Page) and /pages/:slug (read + edit).
 * Loaded only with the Library chunk (library-view.tsx hands over when the Library view carries a Pages screen), so the
 * shared workspace bundle does not grow. Everything a Page says is drawn as React text nodes (page-markdown.ts).
 */
import { Fragment, useContext, useMemo, useState, type ReactNode } from "react";
import { FormToken } from "../ui/post-form.js";
import type { PagesScreen } from "../../contracts/pages-view.js";
import { KButton, KLinkButton, KNotice, KPageHeader } from "../ui/kit/index.js";
import { pagePlainText, parsePageMarkdown, type PageBlock, type PageInline } from "./page-markdown.js";

type Mode = "edit" | "split" | "preview";
type ResolvedLink = Extract<PagesScreen, { screen: "page" }>["links"][number];
type Embed = Extract<ResolvedLink, { kind: "roadmap-embed" }>;

const GENRE_WORDS: Record<string, string> = { note: "Note", spec: "Spec", roadmap: "Roadmap", "user-journey": "User journey", "ab-decision": "A/B decision", deck: "Deck" };
const repoQuery = (repo: string | null) => repo === null ? "" : "?repo=" + encodeURIComponent(repo);
const pageHref = (slug: string, repo: string | null) => "/pages/" + encodeURIComponent(slug) + repoQuery(repo);

function Inline({ pieces, links, repo }: { pieces: readonly PageInline[]; links: readonly ResolvedLink[]; repo: string | null }) {
  return <>{pieces.map((piece, index) => {
    switch (piece.kind) {
      case "text": return <Fragment key={index}>{piece.text}</Fragment>;
      case "bold": return <strong key={index}>{piece.text}</strong>;
      case "emphasis": return <em key={index}>{piece.text}</em>;
      case "code": return <code key={index}>{piece.text}</code>;
      case "link": return <a key={index} className="k-link" href={piece.url} rel="noopener noreferrer">{piece.label}</a>;
      case "wiki": {
        const known = links.find((one): one is Extract<ResolvedLink, { kind: "page" }> => one.kind === "page" && one.target === piece.target);
        const missing = known !== undefined && !known.exists;
        return <a key={index} className={"k-link page-wiki" + (missing ? " page-wiki-missing" : "")} href={pageHref(piece.target, repo)}
          title={missing ? "No page " + piece.target + " yet" : known?.title ?? piece.target}>{piece.label ?? known?.title ?? piece.target}</a>;
      }
      case "roadmap-item": {
        const known = links.find((one): one is Extract<ResolvedLink, { kind: "roadmap-item" }> => one.kind === "roadmap-item" && one.target === piece.target);
        const words = piece.label ?? (known?.title ? piece.target.toUpperCase() + " · " + known.title : piece.target.toUpperCase());
        return known !== undefined && !known.exists
          ? <span key={index} className="page-pill page-pill-missing" title="No such Roadmap item">{words}</span>
          : <a key={index} className="page-pill" href={known?.href ?? "/roadmap/" + piece.target}>{words}</a>;
      }
    }
  })}</>;
}

function EmbedTable({ embed, board }: { embed: { board: string; view: string }; board: Embed | undefined }) {
  if (board === undefined || !board.exists) return <p className="page-embed-missing">Roadmap board "{embed.board}" isn't available.</p>;
  const columns = board.columns;
  return <div className="page-embed" data-page-embed={board.board}>
    <div className="page-embed-title">Roadmap · {board.boardName ?? board.board} <span className="page-live">live</span></div>
    <div className="page-embed-scroll"><table>
      <thead><tr><th>Item</th><th>Title</th><th>Column</th><th>Priority</th></tr></thead>
      <tbody>{columns.flatMap(column => column.items.map(item => <tr key={column.id + ":" + item.id}>
        <td><a className="page-pill" href={"/roadmap/" + encodeURIComponent(item.id)}>{item.id.toUpperCase()}</a></td>
        <td>{item.title}</td><td>{column.name}</td><td>{item.priority}</td>
      </tr>))}
      {columns.every(column => column.items.length === 0) && <tr><td colSpan={4}>Nothing on this board yet.</td></tr>}</tbody>
    </table></div>
  </div>;
}

function PagePreview({ body, links, repo }: { body: string; links: readonly ResolvedLink[]; repo: string | null }) {
  const blocks = useMemo(() => parsePageMarkdown(body), [body]);
  const inline = (pieces: readonly PageInline[]) => <Inline pieces={pieces} links={links} repo={repo} />;
  const lines = (all: readonly PageInline[][]) => all.map((line, index) => <Fragment key={index}>{index > 0 && <br />}{inline(line)}</Fragment>);
  return <div className="page-preview" data-page-preview="">
    {blocks.map((block: PageBlock, index) => {
      switch (block.kind) {
        case "heading": {
          const Tag = ("h" + Math.min(6, block.level + 1)) as "h2" | "h3" | "h4" | "h5" | "h6";
          return <Tag key={index}>{inline(block.pieces)}</Tag>;
        }
        case "paragraph": return <p key={index}>{lines(block.lines)}</p>;
        case "list": return block.ordered
          ? <ol key={index}>{block.items.map((item, at) => <li key={at} value={item.value}>{inline(item.pieces)}</li>)}</ol>
          : <ul key={index}>{block.items.map((item, at) => <li key={at}>{inline(item.pieces)}</li>)}</ul>;
        case "code": return <pre key={index}><code>{block.code}</code></pre>;
        case "quote": return <blockquote key={index}>{lines(block.lines)}</blockquote>;
        case "callout": return <aside key={index} className={"page-callout page-callout-" + block.tone} data-callout={block.tone}>
          <div className="page-callout-label">{block.label}</div>{lines(block.lines)}</aside>;
        case "rule": return <hr key={index} />;
        case "roadmap-embed": return <EmbedTable key={index} embed={block}
          board={links.find((one): one is Embed => one.kind === "roadmap-embed" && one.board === block.board)} />;
      }
    })}
  </div>;
}

type Conflict = { theirs: { body: string; digest: string; title: string } | null };

function PageEditor({ screen }: { screen: Extract<PagesScreen, { screen: "page" }> }) {
  const { page, repo } = screen;
  const csrf = useContext(FormToken);
  const [body, setBody] = useState(page.body);
  const [saved, setSaved] = useState(page.body);
  const [digest, setDigest] = useState(page.digest);
  const [mode, setMode] = useState<Mode>("preview");
  const [focus, setFocus] = useState(false);
  const [status, setStatus] = useState("");
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [busy, setBusy] = useState(false);
  const dirty = body !== saved;
  const api = "/api/pages/" + encodeURIComponent(page.slug) + repoQuery(repo);

  async function save(expected: string | null, text = body) {
    setBusy(true);
    setStatus("Saving…");
    try {
      const answer = await fetch(api, { method: "POST", credentials: "same-origin",
        headers: { "content-type": "application/json", "x-csrf-token": csrf },
        body: JSON.stringify({ repo, body: text, rationale: "Edited in Pages", ...(expected === null ? {} : { expectedDigest: expected }) }) });
      const data = await answer.json().catch(() => ({})) as { ok?: boolean; message?: string; page?: { digest: string; body: string } };
      if (answer.status === 409) {
        const theirs = await fetch(api, { credentials: "same-origin" }).then(one => one.json()).catch(() => null) as { page?: { body: string; digest: string; frontmatter: { title: string } } } | null;
        setConflict({ theirs: theirs?.page ? { body: theirs.page.body, digest: theirs.page.digest, title: theirs.page.frontmatter.title } : null });
        setStatus("");
        return;
      }
      if (!answer.ok || !data.ok || !data.page) { setStatus(data.message ?? "Couldn't save this page."); return; }
      setDigest(data.page.digest);
      setSaved(text);
      setConflict(null);
      setStatus("Saved");
    } catch {
      setStatus("Couldn't reach the server. Your text is still here.");
    } finally {
      setBusy(false);
    }
  }

  async function copyPlain() {
    const blocks = parsePageMarkdown(body);
    const text = pagePlainText(page.frontmatter.title, blocks, board => {
      const found = screen.links.find((one): one is Embed => one.kind === "roadmap-embed" && one.board === board);
      return (found?.columns ?? []).flatMap(column => column.items.map(item => [item.id.toUpperCase(), item.title, column.name]));
    });
    try { await navigator.clipboard.writeText(text); setStatus("Copied plain text"); } catch { setStatus("Couldn't copy"); }
  }

  const modes: [Mode, string][] = [["edit", "Edit"], ["split", "Split"], ["preview", "Preview"]];
  return <section className={"so-library page-surface" + (focus ? " page-focus" : "")} data-kit-page data-page-mode={mode}>
    <div className="page-chrome">
      <KPageHeader title={page.frontmatter.title} ctx={<a className="k-link" href={"/pages" + repoQuery(repo)}>All pages</a>} />
      <p className="page-meta">{[GENRE_WORDS[page.frontmatter.genre] ?? page.frontmatter.genre, page.frontmatter.status, page.path].join(" · ")}</p>
      <div className="page-toolbar" role="toolbar" aria-label="Page tools">
        <div className="page-modes" role="group" aria-label="View mode">
          {modes.map(([one, label]) => <button key={one} type="button" className="page-tool" aria-pressed={mode === one} onClick={() => setMode(one)}>{label}</button>)}
        </div>
        <button type="button" className="page-tool" aria-pressed={focus} onClick={() => setFocus(!focus)}>Focus</button>
        <button type="button" className="page-tool" onClick={() => void copyPlain()}>Copy for Slack</button>
        {screen.canEdit && <KButton type="button" variant="primary" label={dirty ? "Save" : "Saved"} disabled={busy || !dirty} onClick={() => void save(digest)} />}
        <span className="page-status" role="status">{status}</span>
      </div>
    </div>
    {conflict !== null && <div className="page-conflict" role="alert" data-page-conflict="">
      <p>Someone else saved this page since you opened it. Your text is kept here; nothing was overwritten.</p>
      {conflict.theirs !== null && <details><summary>Show their version</summary><pre>{conflict.theirs.body}</pre></details>}
      <div className="page-conflict-acts">
        <KButton type="button" variant="primary" label="Keep mine" disabled={busy} onClick={() => void save(conflict.theirs?.digest ?? null)} />
        <KButton type="button" label="Take theirs" disabled={busy || conflict.theirs === null} onClick={() => {
          if (conflict.theirs === null) return;
          setBody(conflict.theirs.body); setSaved(conflict.theirs.body); setDigest(conflict.theirs.digest); setConflict(null); setStatus("Showing their version");
        }} />
      </div>
    </div>}
    <div className={"page-panes page-panes-" + mode}>
      {mode !== "preview" && <textarea className="page-editor" aria-label="Page Markdown" spellCheck value={body} readOnly={!screen.canEdit}
        onChange={event => setBody(event.target.value)} />}
      {mode !== "edit" && <PagePreview body={body} links={screen.links} repo={repo} />}
    </div>
    <footer className="page-backlinks" data-page-backlinks="">
      <h2>Backlinks</h2>
      {screen.backlinks.length === 0 ? <p className="page-meta">No other page links here yet.</p>
        : <ul>{screen.backlinks.map(one => <li key={one.slug}><a className="k-link page-wiki" href={pageHref(one.slug, repo)}>{one.title}</a></li>)}</ul>}
    </footer>
  </section>;
}

function slugFrom(title: string): string {
  return title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80).replace(/-+$/g, "");
}

function PagesList({ screen }: { screen: Extract<PagesScreen, { screen: "list" }> }) {
  const csrf = useContext(FormToken);
  const [title, setTitle] = useState("");
  const [slug, setSlug] = useState("");
  const [slugEdited, setSlugEdited] = useState(false);
  const [genre, setGenre] = useState(screen.genres[0] ?? "note");
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const repo = screen.repo;

  async function create() {
    setBusy(true);
    setProblem("");
    try {
      const answer = await fetch("/api/pages", { method: "POST", credentials: "same-origin",
        headers: { "content-type": "application/json", "x-csrf-token": csrf },
        body: JSON.stringify({ repo, slug, genre, title, rationale: "Created in Pages" }) });
      const data = await answer.json().catch(() => ({})) as { ok?: boolean; message?: string };
      if (answer.status === 201 && data.ok) { window.location.assign(pageHref(slug, repo)); return; }
      setProblem(data.message ?? "Couldn't create this page.");
    } catch {
      setProblem("Couldn't reach the server.");
    } finally {
      setBusy(false);
    }
  }

  return <section className="so-library page-surface" data-kit-page data-pages-list="">
    <KPageHeader title="Pages" ctx={<a className="k-link" href="/library">Library</a>} />
    {screen.projects.length > 1 && <nav className="page-projects" aria-label="Project">
      {screen.projects.map(one => <a key={one.path} className={"page-tool" + (one.path === repo ? " page-tool-on" : "")} href={"/pages?repo=" + encodeURIComponent(one.path)}
        aria-current={one.path === repo ? "page" : undefined}>{one.name}</a>)}
    </nav>}
    {screen.problem !== null ? <KNotice>{screen.problem}</KNotice> : <>
      {screen.canEdit && repo !== null && <form className="page-new" onSubmit={event => { event.preventDefault(); void create(); }}>
        <h2>New page</h2>
        <label>Title<input className="k-input" value={title} maxLength={200} required onChange={event => {
          setTitle(event.target.value); if (!slugEdited) setSlug(slugFrom(event.target.value));
        }} /></label>
        <label>Slug<input className="k-input" value={slug} maxLength={80} required onChange={event => { setSlugEdited(true); setSlug(event.target.value); }} /></label>
        <fieldset className="page-genres"><legend>Start from</legend>
          {screen.genres.map(one => <label key={one} className="page-genre"><input type="radio" name="genre" value={one} checked={genre === one} onChange={() => setGenre(one)} />{GENRE_WORDS[one] ?? one}</label>)}
        </fieldset>
        <KButton type="submit" variant="primary" label="Create page" disabled={busy || title.trim() === "" || slug === ""} />
        {problem !== "" && <p className="page-problem" role="alert">{problem}</p>}
      </form>}
      {screen.pages.length === 0 ? <p className="page-meta">No pages yet.</p>
        : <ul className="page-list">{screen.pages.map(one => <li key={one.slug}>
          <a className="page-list-row" href={pageHref(one.slug, repo)}><span className="page-list-title">{one.title}</span>
            <span className="page-meta">{(GENRE_WORDS[one.genre] ?? one.genre) + " · " + one.status}</span></a>
        </li>)}</ul>}
      {screen.invalid.length > 0 && <KNotice>{screen.invalid.length + " page file(s) couldn't be read: " + screen.invalid.map(one => one.slug).join(", ")}</KNotice>}
    </>}
  </section>;
}

export function PagesScreenView({ screen }: { screen: PagesScreen }): ReactNode {
  if (screen.screen === "list") return <PagesList screen={screen} />;
  if (screen.screen === "missing") return <section className="so-library page-surface" data-kit-page>
    <KPageHeader title="Page unavailable" />
    <p>{screen.message}</p>
    <KLinkButton label="All pages" href={"/pages" + repoQuery(screen.repo)} />
  </section>;
  return <PageEditor key={screen.page.slug + ":" + screen.repo} screen={screen} />;
}
