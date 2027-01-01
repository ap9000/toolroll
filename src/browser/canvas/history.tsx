import { useEffect, useRef, useState } from "react";
import type { PageHistory, PageRead, PageVersion } from "../../contracts/canvas-page.js";
import { KButton } from "../ui/kit/index.js";
import { pageReader, stageVersion } from "./read.js";
import type { Changes } from "./changes.js";

const messages: Record<string, string> = {
  draft: "You have an unsaved draft. Go back and open Edit to finish it first.",
  storage: "Couldn’t keep a draft in this tab. Check browser storage and try again.",
  "no-git": "This project doesn’t use Git.",
  unborn: "This project has no commits yet.",
  expired: "History expired. Load it again.",
  moved: "The page changed. Reload history.",
  oversized: "This version is too large to compare.",
  invalid: "This version isn’t a readable Page.",
  unreadable: "Couldn’t read history.",
  unsupported: "Update Toolroll to read Page history.",
};

const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

export default function History({ detail, unavailable, edit, render: Diff }: {
  detail: PageRead; edit: (() => void) | undefined; unavailable: () => void; render: typeof Changes;
}) {
  const [entries, setEntries] = useState<PageVersion[]>([]);
  const [next, setNext] = useState("");
  const [limited, setLimited] = useState(false);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [diff, setDiff] = useState<[string, string]>();
  const [problem, setProblem] = useState("");
  const [loading, setLoading] = useState(true);
  const pending = useRef<AbortController | null>(null);
  const { page } = detail;
  async function load(cursor: string, left = "", right = "", restore = false) {
    pending.current?.abort();
    const request = new AbortController();
    pending.current = request;
    const { signal } = request;
    setLoading(true);
    setProblem("");
    setDiff(undefined);
    setFrom(left);
    setTo(right);
    const read = pageReader<PageHistory>(detail, "history", signal, unavailable);
    async function text(ref: string) {
      if (!ref) return page.frontmatter.title + "\n" + page.body;
      const data = await read(ref);
      if (data.state !== "version" || data.ref !== ref) throw Error(data.state);
      return data.title + "\n" + data.body;
    }
    let listing = !!cursor;
    try {
      if (cursor) {
        if (cursor === "list" && (await read("capabilities")).state !== "supported") throw Error("unsupported");
        const data = await read(cursor);
        if (data.state !== "list") throw Error(data.state);
        if (data.entries.length > 20 || (cursor !== "list" && entries.length + data.entries.length > 1000)) throw Error();
        setEntries(cursor === "list" ? data.entries : [...entries, ...data.entries]);
        setNext(data.next ?? "");
        setLimited(data.limited);
        const first = data.entries.find(entry => !entry.deleted);
        if (!left && first) {
          left = first.ref;
          setFrom(left);
        }
        listing = false;
      }
      if (restore && edit && left && !right) {
        const version = await read(left);
        signal.throwIfAborted();
        if (version.state !== "version") throw Error(version.state);
        stageVersion(detail, left, version);
        edit();
      } else if (left) {
        const before = await text(left);
        signal.throwIfAborted();
        const after = await text(right);
        if (!signal.aborted) setDiff([before, after]);
      }
    } catch (error) {
      if (signal.aborted) return;
      const code = error instanceof Error && Object.hasOwn(messages, error.message) ? error.message : "unreadable";
      if (listing || code === "moved" || code === "expired") {
        setEntries([]); setNext(""); setLimited(false); setFrom(""); setTo("");
      }
      setProblem(code);
    } finally { if (!signal.aborted) setLoading(false); }
  }
  useEffect(() => {
    void load("list");
    return () => pending.current?.abort();
  }, []);
  useEffect(() => {
    // A tab returning after a permission change must revalidate before showing old text again.
    const resume = () => {
      if (document.hidden) { pending.current?.abort(); setDiff(undefined); }
      else void load(from ? "" : "list", from, to);
    };
    document.addEventListener("visibilitychange", resume);
    return () => document.removeEventListener("visibilitychange", resume);
  }, [from, to]);
  const picker = (first: boolean) => {
    const label = first ? "From version" : "Compare with";
    return <label>{label}
      <select aria-label={label} value={first ? from : to} onChange={e => {
        const ref = e.target.value;
        void load("", first ? ref : from, first ? (ref === to ? "" : to) : ref);
      }}>
        {!first && <option value="">Current file</option>}
        {entries.map(v => <option key={v.ref} value={v.ref} disabled={v.deleted || (!first && v.ref === from)}>
          {date.format(new Date(v.committedAt))} · {v.commit.slice(0,8)}{v.deleted ? " (deleted)" : ""}
        </option>)}
      </select>
    </label>;
  };
  return <div className="cv-body" tabIndex={0}><div className="cv-paper cv-history">
    {from && <>
      <div className="cv-pickers">{picker(true)}{picker(false)}</div>
      <details><summary>Details</summary>{[from,to].map(ref => {
        const v = entries.find(one => one.ref === ref);
        return v && <p key={ref}><bdi>{v.author}</bdi> · {new Date(v.committedAt).toLocaleString()}<br/><code>{v.commit}</code></p>;
      })}</details>
    </>}
    {loading ? <p role="status">Reading history…</p> : problem ? <div role="status">{problem === "moved" && detail.repo !== "personal" ? "The latest commit changed. Reload history." : messages[problem]}{" "}
      {["expired","moved","unreadable","storage"].includes(problem) &&
        <KButton label="Try again" onClick={() => void (from ? load("", from, to) : load("list"))} />}</div> :
      !from && <p>{next || limited ? "No Page versions found so far." : "No earlier version of this Page."}</p>}
    {next && <KButton variant="ghost" disabled={loading} label="Look further back" onClick={() => void load(next,from,to)} />}
    {limited && <p>Showing the latest 1,000 versions.</p>}
    {edit && !to && diff && diff[0] !== diff[1] &&
      <KButton label="Restore as draft" onClick={() => void load("", from, "", true)} />}
    {diff && <Diff paged key={from + to} option="" base={{state:"edit",body:diff[0]}} current={diff[1]} />}
  </div></div>;
}
