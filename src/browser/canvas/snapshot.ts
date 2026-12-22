type Style = {size: number; bold?: boolean; italic?: boolean; mono?: boolean; color?: string};

export async function snapshot(root: HTMLElement, title: string): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.dataset.scheme = "light";
  canvas.hidden = true;
  document.body.append(canvas);
  const tokens = getComputedStyle(canvas);
  const color = (name: string) => tokens.getPropertyValue("--tr-" + name).trim();
  const paper = color("surface-content"), ink = color("text-primary"), muted = color("text-secondary");
  const link = color("tint-action"), rule = color("separator"), fill = color("surface-raised");
  canvas.remove();
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas unavailable");
  const ops: (() => void)[] = [];
  const body = {size:16};
  let y = 36, shortened = false;
  const limit = 3920;
  const strip = (x: number, top: number, width: number, height: number, color: string) => {
    ops.push(() => { ctx.fillStyle = color; ctx.fillRect(x, top, width, height); });
  };
  function line(node: Node | string, x: number, right: number, style: Style, prefix = "") {
    let left = x;
    const height = Math.ceil(style.size * 1.55);
    function newline() { y += height; left = x; }
    function write(text: string, face: Style) {
      const font = `${face.italic ? "italic " : ""}${face.bold ? 600 : 400} ${face.size}px ${face.mono ? "ui-monospace, monospace" : "system-ui, sans-serif"}`;
      ctx!.font = font;
      const put = (word: string, width: number) => {
        if (left > x && left + width > right) newline();
        if (y > limit) { shortened = true; return; }
        const baseline = y + style.size, at = left;
        ops.push(() => {
          ctx!.font = font;
          ctx!.fillStyle = face.color ?? ink;
          ctx!.fillText(word, at, baseline);
        });
        left += width;
      };
      for (const word of text.match(/\n|[^\S\n]+|\S+/gu) ?? []) {
        if (shortened) break;
        if (word === "\n") { newline(); continue; }
        const width = ctx!.measureText(word).width;
        if (width > right - x) {
          for (const char of word) {
            if (shortened) break;
            put(char, ctx!.measureText(char).width);
          }
        } else put(word, width);
      }
    }
    function inline(part: Node, face: Style) {
      if (shortened) return;
      if (part.nodeType === Node.TEXT_NODE) { write(part.textContent ?? "", face); return; }
      const tag = part.nodeName;
      if (tag === "BR") { newline(); return; }
      const next = {...face};
      if (tag === "STRONG") next.bold = true;
      if (tag === "EM") next.italic = true;
      if (tag === "CODE") { next.mono = true; next.size = 14; }
      if (tag === "A") next.color = link;
      for (const child of part.childNodes) inline(child, next);
    }
    if (prefix) write(prefix, style);
    if (typeof node === "string") write(node, style);
    else inline(node, style);
    newline();
  }
  line(title, 40, 680, {size:26, bold:true});
  y += 16;
  const blocks = root.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6,p,li,pre,table,hr");
  for (const block of blocks) {
    if (y > limit) { shortened = true; break; }
    const tag = block.tagName, quote = block.closest("blockquote");
    const start = y, x = quote ? 60 : 40;
    if (tag === "HR") { strip(x,y+6,680-x,1,rule); y += 12; }
    else if (block instanceof HTMLTableElement) {
      for (const row of block.rows) {
        if (y > limit) { shortened = true; break; }
        const top = y, width = (680 - x) / row.cells.length;
        let bottom = y;
        for (const cell of row.cells) {
          y = top;
          const left = x + cell.cellIndex * width;
          line(cell, left, left + width - 8, {size:14, bold:cell.tagName === "TH"});
          bottom = Math.max(bottom, y);
        }
        strip(x,bottom+3,680-x,1,rule);
        y = bottom + 10;
      }
    } else if (tag === "PRE") {
      const index = ops.length;
      y += 10;
      line(block, x+12, 668, {size:14, mono:true});
      y += 10;
      strip(x,start,680-x,y-start,fill);
      ops.splice(index, 0, ops.pop()!);
    } else if (block instanceof HTMLLIElement) {
      const number = block.value || Array.from(block.parentElement!.children).indexOf(block) + 1;
      line(block, x+8, 680, body, block.parentElement?.tagName === "OL" ? number + ". " : "• ");
    } else if (/^H\d$/.test(tag)) {
      if (block === blocks[0] && block.textContent === title) continue;
      line(block, x, 680, {size:tag === "H1" ? 24 : tag === "H2" ? 21 : 18, bold:true});
    } else line(block, x, 680, quote ? {...body,color:muted} : body);
    if (quote) strip(40,start,3,y-start,rule);
    y += tag === "LI" ? 4 : 12;
  }
  if (shortened) {
    y = 3972;
    ops.push(() => { ctx.fillStyle = muted; ctx.font = "14px system-ui"; ctx.fillText("Shortened",40,3972); });
  }
  canvas.width = 1440;
  canvas.height = Math.min(8000, (y + 28) * 2);
  ctx.scale(2,2);
  ctx.fillStyle = paper;
  ctx.fillRect(0,0,720,4000);
  for (const draw of ops) draw();
  return new Promise((resolve,reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("PNG unavailable")), "image/png"));
}
