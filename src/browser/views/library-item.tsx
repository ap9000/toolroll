import { VOCABULARY } from "../../design/vocabulary.js";
import { lazy, Suspense, useState } from "react";
import { LIBRARY_KINDS, LIBRARY_LABEL, type LibraryItemView, type LibraryDetail } from "../../contracts/library-types.js";
import { KDisclose, KDoc, KDocHeader, KEmpty, KLinkButton, KNotice, KNote } from "../ui/kit/index.js";
import { loadCanvas } from "../canvas/attached.js";
import { useBrowserState } from "../render-env.js";
import { threadWhen } from "./when.js";
export { ensureStyles } from "./library-shared.js";

function Capture({ src, label }: { src: string; label: string }) {
  const [failed, setFailed] = useState(false);
  return failed ? <KNotice>Image unavailable. Reload to try again.</KNotice>
    : <a href={src} target="_blank" rel="noopener noreferrer"><img src={src} loading="lazy" alt={label} onError={() => setFailed(true)} /></a>;
}

function Content({ detail, endpoint }: { detail: LibraryDetail; endpoint: string }) {
  switch (detail.type) {
    case "page": return null;
    case "unavailable": return <KNotice>Couldn’t open this item. Reload to try again.</KNotice>;
    case "reference": return <>
      <KNote>Revision {detail.revision}</KNote>
      <p className="library-text">{detail.content}</p>
    </>;
    case "file": return <>
      {detail.mime.startsWith("image/") && <Capture label="Attached image" src={endpoint + "/image"} />}
      <KLinkButton variant="ghost" label="Download" href={endpoint + "/download"} download />
      {detail.text !== null && <><KNote>Text preview</KNote><p className="library-text">{detail.text}</p></>}
      <KDisclose summary="File details">
        <p>{detail.mime} · {detail.bytes} bytes</p><code>SHA-256 {detail.digest}</code>
      </KDisclose>
    </>;
    case "report": {
      const { report, shots, run } = detail.view;
      return <>
        <p>{report.summary}</p>
        <p className="library-text">{report.report}</p>
        {report.items.map((finding, index) => <section key={index}>
          <h2>{finding.title}</h2><p>{finding.why}</p>
          {/^https?:\/\//i.test(finding.url) && <a className="k-link" href={finding.url} target="_blank" rel="noopener noreferrer nofollow">{finding.url}</a>}
        </section>)}
        {shots.map(shot => <figure key={shot.file}>
          {shot.artifactId === null ? <KNote>Screenshot unavailable</KNote> :
            <Capture src={`/r/${run}/evidence/${shot.artifactId}`} label={shot.caption} />}
          <figcaption>{shot.caption}</figcaption>
        </figure>)}
        {report.followUps.length > 0 && <KDisclose summary="Suggested tasks">
          {report.followUps.map((task, index) => <p key={index}><strong>{task.title}</strong> · {task.goal}</p>)}
        </KDisclose>}
        <KLinkButton variant="ghost" href={"/t/" + encodeURIComponent(detail.task)} label="Open task" />
      </>;
    }
    case "canvas": {
      const screens = detail.listing.sections.flatMap(section => section.screens);
      const pins = (screen: string | null) => detail.notes.pins.filter(pin => pin.screen === screen).map(pin =>
        <article key={pin.id} id={pin.id} className="library-pin">
          <KNote>{[pin.status === "filed" ? "Task filed" : pin.status === "done" ? VOCABULARY.groups.done : "Open", pin.variant, pin.element].filter(Boolean).join(" · ")}</KNote>
          <p className="library-text">{pin.body}</p>
          {screen && pin.captureKey && pin.variant && !screens.find(s => s.id === screen)?.variants.some(v => v.key === pin.captureKey) &&
            <p><a className="k-link" target="_blank" rel="noopener noreferrer"
              href={endpoint + "/image?" + new URLSearchParams({screen,variant:pin.variant,key:pin.captureKey})}>Open original capture</a></p>}
          {pin.task && <a className="k-link" href={"/t/" + encodeURIComponent(pin.task.id)}>{pin.task.title || pin.task.id}</a>}
        </article>);
      return <>
        {!screens.length && <KEmpty title="No saved screens" />}
        {detail.listing.sections.map(section => <section key={section.id}>
          <h2>{section.title}</h2>
          {section.screens.map(screen => <div key={screen.id}>
            <h3>{screen.title}</h3>
            {!screen.variants.length && <KNote>No saved capture</KNote>}
            <div className="library-tiles">{screen.variants.map(({variant,key,capturedAt}) =>
              <figure key={key}>
                <Capture key={key} label={screen.title + " · " + variant} src={endpoint + "/image?" + new URLSearchParams({screen:screen.id,variant,key})} />
                <figcaption>{variant} · {threadWhen(capturedAt)}</figcaption>
              </figure>)}</div>
            {pins(screen.id)}
          </div>)}
        </section>)}
        {pins(null)}
        {detail.notes.more && <KNote>Some pins aren’t shown. Open Canvas on your Mac for the full list.</KNote>}
      </>;
    }
  }
}

const Page = lazy(async () => ({default: (await loadCanvas()).LibraryPage}));

export function LibraryItem({ view }: { view: LibraryItemView }) {
  const [ready] = useBrowserState(() => false, () => true);
  const {item, detail} = view;
  if (detail.type === "page") {
    const loading = <p className="k-note" role="status">Opening Canvas…</p>;
    return ready ? <Suspense fallback={loading}><Page key={item.id} detail={detail} back={view.back} /></Suspense> : loading;
  }
  return <div className="so-library library-reader" data-kit-page><KDoc>
    <KDocHeader title={item.title} back={[view.back, "Back to " + LIBRARY_LABEL]}
      meta={[LIBRARY_KINDS[item.kind], item.title === item.project ? "" : item.project, item.maker, threadWhen(item.updatedAt)].filter(Boolean).join(" · ")} />
    <Content key={item.id} detail={detail} endpoint={"/engine/library/items/" + encodeURIComponent(item.id)} />
  </KDoc></div>;
}
