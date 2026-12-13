import { memo, useRef, type ReactNode } from "react";
import { KButton } from "./ui/kit/index.js";

// Only link complete paths present in this patch. Never follow a URL supplied in a reply.
export function patchIndex(patch: string) {
  const paths = new Map<string, number>();
  let start = -1;
  for (const match of patch.matchAll(/^(diff --git |--- a\/|\+\+\+ b\/)(.*)$/gm)) {
    if (match[1] === "diff --git ") start = match.index;
    else if (start >= 0) paths.set(match[2]!.replace(/\t$/, ""), start);
    if (match[1] === "+++ b/") start = -1;
  }
  return paths;
}

function FileLink({ path, offset, direct }: { path: string; offset: number; direct: boolean }) {
  const menu = useRef<HTMLSpanElement>(null);
  function open() {
    menu.current?.hidePopover();
    const pre = document.querySelector<HTMLPreElement>(direct ? "pre[data-direct-chat-diff]" : "#coding-changes pre[data-patch]");
    if (!pre?.firstChild || pre.firstChild.nodeType !== Node.TEXT_NODE || offset >= pre.firstChild.textContent!.length) return;
    const details = pre.closest("details");
    if (details) details.open = true;
    const range = document.createRange();
    range.setStart(pre.firstChild, offset);
    range.setEnd(pre.firstChild, offset + 1);
    pre.tabIndex = 0;
    pre.focus({ preventScroll: true });
    pre.scrollTop += range.getBoundingClientRect().top - pre.getBoundingClientRect().top;
    window.scrollBy(0, range.getBoundingClientRect().top - window.innerHeight / 3);
  }
  return <>
    <button className="k-link" type="button" onClick={open} onContextMenu={event => {
      if (!menu.current?.showPopover) return;
      event.preventDefault();
      const el = menu.current;
      el.showPopover();
      const rect = event.currentTarget.getBoundingClientRect();
      el.style.margin = "0";
      el.style.left = Math.max(0, Math.min(rect.left, innerWidth - el.offsetWidth)) + "px";
      el.style.top = Math.max(0, Math.min(rect.bottom, innerHeight - el.offsetHeight)) + "px";
      el.querySelector("button")?.focus();
    }}>{path}</button>
    <span ref={menu} popover="auto"><KButton type="button" onClick={open} label="Open diff" /></span>
  </>;
}

export const ReplyDiff = memo(function ReplyDiff({ text, paths, format }: {
  text: string; paths: Map<string, number>; format?: (text: string) => ReactNode;
}) {
  const parts: ReactNode[] = [];
  let end = 0;
  if (paths.size) for (const match of text.matchAll(/\x60([^\x60\n]+)\x60|(?:^|(?<=[\s([']))([\p{L}\p{N}._@/-]+)/gu)) {
    const path = (match[1] ?? match[2]!).replace(/:\d+(?::\d+)?$/, "").replace(/\.$/, "");
    const offset = paths.get(path);
    if (offset === undefined) continue;
    const start = match.index + (match[1] ? 1 : 0);
    parts.push(text.slice(end, start), <FileLink key={start} path={path} offset={offset} direct={!format} />);
    end = start + path.length;
  }
  if (end === 0 && format) return format(text);
  parts.push(text.slice(end));
  return <>{parts}</>;
});
