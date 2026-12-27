/** Native React renderers for structured `ChatCard` and `BrowserCardBlock[]` card bodies. */
import { Fragment } from "react";
import type { BrowserCardBlock, BrowserCardSpan } from "../../browser-workspace.js";
import { activityAge, activitySummary, computerLoad } from "../../card-activity.js";
import { useNow } from "../live-task.js";
import { KDisclose } from "./kit/index.js";
import type { CardActivity, ChatCard, ChatCardBlock } from "../../contracts/chat-card.js";

const LEAD_NOTE_WORDS = "The lead's note, not Toolroll's records";
const REPORT_WORDS = "Reported by the agent, not Toolroll's records";
const CHART_COLORS = 5;

const moreWords = (more: number): string => `and ${more} more`;

function CardChart({ block }: { block: Extract<ChatCardBlock, { kind: "chart" }> }) {
  const top = Math.max(...block.points.map(one => one.value), 0) || 1;
  const summary = block.points.map(one => `${one.label}: ${one.shown}`).join(", ");
  if (block.chart === "bar") {
    return <ul className="tc-bars" aria-label={block.heading}>
      {block.points.map((one, index) => <li key={index}>
        <span className="tc-bar-label">{one.label}</span>
        <span className="tc-bar-track"><span className="tc-bar-fill" style={{ width: `${Math.max(1, Math.round(one.value / top * 100))}%` }} /></span>
        <span className="tc-bar-value">{one.shown}</span>
      </li>)}
    </ul>;
  }
  if (block.chart === "pie") {
    const total = block.points.reduce((sum, one) => sum + one.value, 0) || 1;
    let at = 0;
    const slices = block.points.map((one, index) => {
      const share = one.value / total * 100;
      const from = at;
      at += share;
      return <circle key={index} className={`tc-slice tc-c${index % CHART_COLORS}`} r="15.915" cx="20" cy="20" fill="none" strokeWidth="7" pathLength={100} strokeDasharray={`${share.toFixed(3)} ${(100 - share).toFixed(3)}`} strokeDashoffset={(25 - from).toFixed(3)} />;
    });
    return <div className="tc-pie">
      <svg viewBox="0 0 40 40" role="img" aria-label={`${block.heading}. ${summary}`}>{slices}</svg>
      <ul className="tc-legend">
        {block.points.map((one, index) => <li key={index}><span className={`tc-key tc-c${index % CHART_COLORS}`} />{one.label}<strong>{one.shown}</strong></li>)}
      </ul>
    </div>;
  }
  const width = 300, height = 90;
  const step = block.points.length > 1 ? width / (block.points.length - 1) : 0;
  const line = block.points.map((one, index) => `${Math.round(index * step)},${Math.round(height - one.value / top * (height - 6) - 2)}`).join(" ");
  return <figure className="tc-line">
    <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label={`${block.heading}. ${summary}`}>
      {block.chart === "area" && <polygon className="tc-area" points={`0,${height} ${line} ${width},${height}`} />}
      <polyline className="tc-stroke" points={line} fill="none" vectorEffect="non-scaling-stroke" />
    </svg>
    <figcaption>{summary}</figcaption>
  </figure>;
}

function Activity({ activity, asOf }: { activity: CardActivity; asOf: string }) {
  const updated = activityAge(asOf, new Date(useNow(60_000)));
  const counts = (one: CardActivity | CardActivity["projects"][number]) => {
    const { failure, detail } = activitySummary(one, one === activity);
    return <>{failure && <span className="tc-failed">{failure}</span>}{detail}</>;
  };
  return <div className="tc-activity so-native-region">
    <div><h3>{activity.running} running</h3>{counts(activity)}</div>
    {activity.unblock && <div className="tc-unblock"><strong>{activity.unblock.line}</strong>{activity.unblock.title}<a className="k-link" href={activity.unblock.path}>{activity.unblock.label}</a></div>}
    {activity.computers.length > 0 && <div className="tc-group">
      {activity.computers.map((one, index) => {
        const { name, online, running, capacity } = one, load = computerLoad(one);
        return <div key={index} role="group" aria-label={`${name}, ${load}${online && capacity ? " running" : ""}`}>
          <div className="tc-load" aria-hidden="true"><strong>{name}</strong><span>{load}</span></div>
          {online && capacity > 0 && <div className="tc-meter" aria-hidden="true">
            {capacity > 16 ? <span><i style={{ width: `${Math.min(100, running / capacity * 100)}%` }} /></span>
              : Array.from({ length: capacity }, (_, i) => <span key={i}>{i < running && <i />}</span>)}
          </div>}
        </div>;
      })}
    </div>}
    {(activity.projects.length > 0 || activity.idle.length > 0) && <div className="tc-group">
      {activity.projects.map((one, index) => <div key={index} className="tc-load">
        <span>{one.name}</span><span>{counts(one)}</span>
      </div>)}
      {activity.idle.length > 0 && <KDisclose summary={`${activity.idle.length} more`}>
        <div className="tc-group">{activity.idle.map((name, index) => <span key={index}>{name}</span>)}</div>
      </KDisclose>}
    </div>}
    {updated && <time dateTime={asOf}>{updated}</time>}
  </div>;
}

/** Renders a Toolroll `ChatCard` identically to `webCardHtml` (`src/card-render.ts`). */
export function ChatCardView({ card }: { card: ChatCard }) {
  if (card.activity) return <Activity activity={card.activity} asOf={card.asOf} />;
  const sourced = card.blocks.some(one => one.kind !== "text" && one.kind !== "divider");
  const marked = card.blocks.some(one => one.kind === "text" || ((one.kind === "table" || one.kind === "notes") && one.origin === "report"));
  const asOfWords = `${marked ? "Parts not marked otherwise are from Toolroll's records" : "From Toolroll's records"} · ${card.asOf.slice(0, 16).replace("T", " ")} UTC`;
  return <div className="tc-card">
    {card.blocks.map((block, index) => {
      switch (block.kind) {
        case "text":
          return <div key={index} className="tc-lead"><p className="tc-note">{LEAD_NOTE_WORDS}</p><p className="tc-text">{block.text}</p></div>;
        case "divider":
          return <hr key={index} className="tc-rule" />;
        case "facts":
          return <dl key={index} className="tc-facts">{block.items.map((one, itemIndex) => <div key={itemIndex}><dt>{one.label}</dt><dd>{one.value}</dd></div>)}</dl>;
        case "table":
          return <div key={index} className="tc-part">
            {block.heading !== card.title && <h4>{block.heading}</h4>}
            {block.origin === "report" && <p className="tc-note">{REPORT_WORDS}</p>}
            <div className="tc-scroll">
              <table className="tc-table">
                <thead><tr>{block.columns.map((col, colIndex) => <th key={colIndex} scope="col" className={col.numeric ? "tc-num" : undefined}>{col.label}</th>)}</tr></thead>
                <tbody>{block.rows.map((row, rowIndex) => <tr key={rowIndex}>{row.map((cell, cellIndex) => <td key={cellIndex} className={block.columns[cellIndex]?.numeric ? "tc-num" : undefined}>{cell}</td>)}</tr>)}</tbody>
              </table>
            </div>
            {block.more > 0 && <p className="tc-note">{moreWords(block.more)}</p>}
          </div>;
        case "notes":
          return <div key={index} className="tc-part">
            {block.heading !== card.title && <h4>{block.heading}</h4>}
            {block.origin === "report" && <p className="tc-note">{REPORT_WORDS}</p>}
            <ul className="tc-notes">{block.items.map((one, itemIndex) => <li key={itemIndex}>{one}</li>)}</ul>
            {block.more > 0 && <p className="tc-note">{moreWords(block.more)}</p>}
          </div>;
        case "chart":
          return <div key={index} className="tc-part">
            {block.heading !== card.title && <h4>{block.heading}</h4>}
            <CardChart block={block} />
          </div>;
      }
    })}
    {sourced && <p className="tc-note">{asOfWords}</p>}
  </div>;
}

function CardSpans({ spans }: { spans: readonly BrowserCardSpan[] }) {
  return <>{spans.map((span, index) => {
    if (typeof span === "string") return <Fragment key={index}>{span}</Fragment>;
    if (span.kind === "mono") return <span key={index} className="mono">{span.text}</span>;
    if (span.kind === "br") return <br key={index} />;
    return <a key={index} href={span.href}>{span.label}</a>;
  })}</>;
}

/** Renders structured proposal/action card body nodes inside `.so-card-body` or `.lc-card-body`. */
export function CardBody({ blocks, className }: { blocks: readonly BrowserCardBlock[]; className?: string }) {
  if (blocks.length === 0) return null;
  return <div className={className}>
    {blocks.map((block, index) => {
      switch (block.kind) {
        case "heading":
          return <h3 key={index}><CardSpans spans={block.parts} /></h3>;
        case "p":
          return <p key={index} className={block.className} style={block.wrap ? { whiteSpace: "pre-wrap", overflowWrap: "anywhere" } : undefined}><CardSpans spans={block.parts} /></p>;
        case "facts":
          return <dl key={index} className="proposal-facts">
            {block.rows.map((row, rowIndex) => <div key={rowIndex}><dt>{row.label}</dt><dd><CardSpans spans={row.value} /></dd></div>)}
          </dl>;
        case "review-notes":
          return <ul key={index} className="proposal-review-notes">
            {block.items.map((one, itemIndex) => <li key={itemIndex}>
              {one.image !== undefined && <><a href={`/r/${one.image.run}/evidence/${one.image.artifact}`}>Screenshot {one.image.artifact} · result #{one.image.run}</a><br /></>}
              {one.path !== undefined && <><span className="mono">{one.path}{one.line != null ? `:${one.line}` : ""}</span> · </>}
              {one.note}
            </li>)}
          </ul>;
        case "answer-options":
          return block.missing ? <p key={index} className="meta">The decision is gone</p> : <ul key={index} className="answer-options">
            {block.options.map(one => <li key={one.id} className={one.picked ? "picked" : undefined}>
              <strong>{one.label}</strong>
              {one.irreversible && <> <span className="badge">Irreversible</span></>}
              {one.recommended && <> <span className="meta">— the builder recommends this</span></>}
              {one.picked && <> <span className="meta">— proposed</span></>}
              <p className="meta">{one.consequence}</p>
            </li>)}
          </ul>;
        case "rationale":
          return <div key={index} className="proposal-rationale">
            <span className="eyebrow">proposed answer</span>
            <strong>{block.label}</strong>
            <p>{block.rationale}</p>
          </div>;
        case "chat-card":
          return <ChatCardView key={index} card={block.card} />;
      }
    })}
  </div>;
}
