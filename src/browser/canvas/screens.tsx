import { useEffect, useState } from "react";
import type { PageRead } from "../../contracts/canvas-page.js";
import type { TaskResult } from "../../contracts/engine-api.js";
import type { LibraryItemView, LibraryView } from "../../contracts/library-types.js";
import { KButton } from "../ui/kit/index.js";
import { draftsEnded, pageRequest } from "./page-drafts.js";

type Picture = { src: string; label: string };

async function read<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await pageRequest(path, { cache: "no-store", signal });
  if (response.status === 401 || response.status === 403) throw new Error("Access changed");
  if (!response.ok) throw Error();
  return response.json();
}

async function canvas(project: string, signal: AbortSignal): Promise<Picture[]> {
  const root = "/engine/library/items";
  const list = await read<LibraryView>(root + "?" + new URLSearchParams({ kind: "canvas", project }), signal);
  const item = list.items.find(row => row.kind === "canvas");
  if (!item && !list.indexState) return [];
  if (!item || !/^[a-zA-Z0-9_-]{1,100}$/.test(item.id)) throw Error();
  const path = root + "/" + item.id;
  const { detail } = await read<LibraryItemView>(path, signal);
  if (detail.type !== "canvas") throw Error();
  return detail.listing.sections.flatMap(section => section.screens.flatMap(screen =>
    screen.variants.map(({ variant, key }) => ({
      src: path + "/image?" + new URLSearchParams({ screen: screen.id, variant, key }),
      label: screen.title + " · " + variant,
    }))));
}

async function task(id: string, signal: AbortSignal): Promise<Picture[]> {
  const result = await read<TaskResult>("/t/" + encodeURIComponent(id) + "/result", signal);
  const shots = result.screenshots.map(({ url, caption }) => ({ src: url, label: caption }));
  if (result.report?.ok) for (const shot of result.report.shots) {
    if (shot.artifactUrl && !shot.problem) shots.push({ src: shot.artifactUrl, label: shot.caption });
  }
  return shots.filter(({ src }) => /^\/r\/[1-9]\d*\/evidence\/[1-9]\d*$/.test(src) && src.startsWith("/r/" + result.run + "/"));
}

function Compare({ images, failed }: { images: Picture[]; failed: () => void }) {
  const [pair, choose] = useState<[number, number]>([0, 1]);
  return <div className="cv-images cv-compare">{pair.map((index, side) => {
    const image = images[index]!;
    return <div key={side}>
      <select aria-label={side ? "Second screen" : "First screen"} value={index} onChange={event => {
        const next = Number(event.currentTarget.value);
        choose(side ? [pair[0], next] : [next, pair[1]]);
      }}>
        {images.map(({ src, label }, i) =>
          <option key={src} value={i} disabled={i === pair[1 - side]}>{i + 1}. {label || "Screenshot"}</option>)}
      </select>
      <a key={image.src} href={image.src} target="_blank" rel="noopener noreferrer" className="k-link">
        <img src={image.src} alt={image.label || "Open screenshot"} onError={e => { e.currentTarget.hidden = true; failed(); }} />
      </a>
    </div>;
  })}</div>;
}

function Pictures({ detail }: { detail: PageRead }) {
  const [images, set] = useState<Picture[]>([]);
  const [failed, fail] = useState(false);
  const [loading, load] = useState(true);
  const [comparing, compare] = useState(false);
  const [retry, refresh] = useState(0);
  const [visible, resume] = useState(!document.hidden);
  useEffect(() => {
    const visibility = () => resume(!document.hidden);
    document.addEventListener("visibilitychange", visibility);
    return () => document.removeEventListener("visibilitychange", visibility);
  }, []);
  useEffect(() => {
    if (!visible) { set([]); compare(false); return; }
    const controller = new AbortController(), { signal } = controller;
    const end = () => { controller.abort(); set([]); load(false); fail(true); };
    window.addEventListener(draftsEnded, end);
    const sources = detail.returns.filter(r => r.visible && r.kind === "task").map(r => r.id);
    compare(false); set([]); fail(false); load(true);
    void (async () => {
      const pictures = new Map<string, Picture>();
      for (const id of [...sources, null]) {
        try {
          const rows = await (id ? task(id, signal) : canvas(detail.project.id, signal));
          if (signal.aborted) return;
          for (const row of rows) pictures.set(row.src, row);
          set([...pictures.values()]);
        } catch (error) {
          if (signal.aborted) return;
          if (error instanceof Error && error.message === "Access changed") { end(); return; }
          fail(true);
        }
      }
      load(false);
    })();
    return () => { controller.abort(); window.removeEventListener(draftsEnded, end); };
  }, [detail, retry, visible]);
  if (!visible) return null;
  return <>
    {images.length > 1 && <KButton label={comparing ? "Show all" : "Compare screens"} onClick={() => compare(!comparing)} />}
    {comparing && images.length > 1 ? <Compare images={images} failed={() => { compare(false); fail(true); }} /> :
    <div className="cv-images">{images.map(({ src, label }) =>
      <a key={retry + src} href={src} target="_blank" rel="noopener noreferrer" className="k-link">
        <img src={src} alt="" loading="lazy" onError={e => { e.currentTarget.hidden = true; fail(true); }} />
        {label || "Open screenshot"}
      </a>)}</div>}
    {loading ? <p role="status">Loading screens…</p> : failed ?
      <p role="status">Some screens are unavailable. <KButton label="Try again" onClick={() => refresh(n => n + 1)} /></p> :
      !images.length && <p role="status">No saved screens.</p>}
  </>;
}

export default function Screens({ detail }: { detail: PageRead }) {
  const [open, toggle] = useState(false);
  return <details className="cv-screens" onToggle={e => toggle(e.currentTarget.open)}>
    <summary>Screens</summary>
    {open && <Pictures key={JSON.stringify([detail.project.id, detail.page.slug, detail.page.digest, detail.returns])} detail={detail} />}
  </details>;
}
