import { useMemo, useState } from "react";
import type { EvidenceLine as Line } from "../../contracts/page-citations.js";
import { pageParts } from "../../contracts/canvas-page.js";
import type { PageRead as Detail } from "../../contracts/canvas-page.js";

export function section(body: string, key: string) {
  if (!key) return body;
  const parts = pageParts(body);
  if (!parts.options.length) return body;
  const selected = parts.options.find(option => option.key === key);
  const middle = !selected ? "" :
    `## Option ${key}${selected.title ? ": " + selected.title : ""}\n${selected.body}`;
  return [parts.before, middle, parts.after].join("\n");
}

function compare(before: string, after: string) {
  if (before === after) return [];
  const lines = (text: string) => text ? text.split(/\r?\n/) : [];
  const a = lines(before), b = lines(after);
  let i = 0, j = 0, end = a.length, last = b.length;
  while (i < end && j < last && a[i] === b[j]) { i++; j++; }
  while (end > i && last > j && a[end-1] === b[last-1]) { end--; last--; }
  const result: Line[] = [];
  const same = (start: number, count: number) => {
    if (count > 6) result.push({kind:"fold", text:`${count} unchanged lines`});
    else for (let n = 0; n < count; n++) result.push({kind:"same", text:a[start+n]!});
  };
  same(0, i);
  if (a.length + b.length <= 4000 && i < end && j < last) {
    const width = last + 1;
    const lcs = new Uint16Array((end + 1) * width);
    for (let x = end - 1; x >= i; x--) for (let y = last - 1; y >= j; y--) {
      const at = x * width + y;
      lcs[at] = a[x] === b[y] ? 1 + lcs[at + width + 1]! : Math.max(lcs[at + width]!, lcs[at + 1]!);
    }
    while (i < end && j < last) {
      const at = i * width + j;
      if (a[i] === b[j]) {
        const start = i;
        while (i < end && j < last && a[i] === b[j]) { i++; j++; }
        same(start, i - start);
      } else if (lcs[at + width]! >= lcs[at + 1]!) result.push({kind:"removed", text:a[i++]!});
      else result.push({kind:"added", text:b[j++]!});
    }
  }
  while (i < end) result.push({kind:"removed", text:a[i++]!});
  while (j < last) result.push({kind:"added", text:b[j++]!});
  same(end, a.length - end);
  return result;
}

export function Changes({ base, current, option, paged = false }: {base: Detail["base"]; current: string; option: string; paged?: boolean}) {
  // By the words compared, not the object they came in: the same lines keep the reader's place when the page is drawn again.
  const before = base?.state === "ok" || base?.state === "edit" ? base.body : null;
  const lines = useMemo(() => before === null ? [] : compare(section(before, option), current), [before, current, option]);
  if (!base) return <div role="status" className="cv-loading">Reading changes…</div>;
  if (base.state === "unreadable") return <p role="status">Couldn’t read the last saved version.</p>;
  if (base.state === "none") return <p role="status">Nothing saved in git yet, so everything here is new.</p>;
  if (!lines.length) return <p role="status">{base.state === "edit" ? "The title and text are the same." : "No changes since the last commit."}</p>;
  return <DiffRows lines={lines} size={paged ? 300 : lines.length} />;
}

export function DiffRows({lines,size}: {lines:Line[];size:number}) {
  const [range, move] = useState<{ lines: Line[]; start: number }>();
  const start = range?.lines === lines ? range.start : 0;
  const show = (start: number) => move({lines,start});
  return <>{lines.length > size && <div className="cv-actions">
    <button type="button" className="k-link" disabled={!start} onClick={() => show(start-size)}>Previous</button>
    <span role="status">{start+1}–{Math.min(start+size,lines.length)} of {lines.length}</span>
    <button type="button" className="k-link" disabled={start+size >= lines.length} onClick={() => show(start+size)}>Next</button>
  </div>}
  <div className="cv-lines">{lines.slice(start,start+size).map(({kind,text}, index) =>
    <div key={index} className={`cv-${kind}`}>
      {(kind === "added" || kind === "removed") && <><span className="k-sr">{kind} </span><span aria-hidden>{kind === "added" ? "+" : "−"}</span></>}
      {text}
    </div>)}</div></>;
}
