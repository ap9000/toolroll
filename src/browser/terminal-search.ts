import type { ITerminalAddon, Terminal, IBuffer } from "@xterm/xterm";

type Hit = { col: number; row: number; length: number };

// Match logical lines, mapping UTF-16 offsets back to terminal cells (wide and combining glyphs).
export function terminalHits(buffer: Pick<IBuffer, "length" | "getLine">, cols: number, query: string): Hit[] {
  if (!query) return [];
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  const hits: Hit[] = [];
  let text = "", starts: number[] = [], ends: number[] = [];
  for (let row = 0; row < buffer.length; row++) {
    const line = buffer.getLine(row);
    if (!line) continue;
    for (let col = 0; col < line.length; col++) {
      const cell = line.getCell(col);
      if (!cell || !cell.getWidth()) continue;
      const chars = cell.getChars() || " ";
      text += chars;
      for (let i = 0; i < chars.length; i++) {
        starts.push(row * cols + col);
        ends.push(row * cols + col + cell.getWidth());
      }
    }
    if (buffer.getLine(row + 1)?.isWrapped) continue;
    for (const match of text.trimEnd().matchAll(pattern)) {
      const start = starts[match.index]!;
      hits.push({ col: start % cols, row: Math.floor(start / cols), length: ends[match.index + match[0].length - 1]! - start });
    }
    text = ""; starts = []; ends = [];
  }
  return hits;
}

export class TerminalSearch implements ITerminalAddon {
  private term?: Terminal;
  private hits: Hit[] = [];
  private index = 0;
  private query = "";
  private version = 0;
  private indexed = -1;
  private subscriptions: { dispose(): void }[] = [];
  activate(term: Terminal) {
    this.term = term;
    const dirty = () => { this.version++; };
    this.subscriptions = [term.onWriteParsed(dirty), term.onResize(dirty)];
  }
  find(query: string, step = 0) {
    const term = this.term!;
    if (query !== this.query || this.version !== this.indexed) {
      this.hits = terminalHits(term.buffer.active, term.cols, query);
      if (this.query !== query) this.index = 0;
      this.query = query;
      this.indexed = this.version;
    }
    term.clearSelection();
    const count = this.hits.length;
    if (!count) return "0 / 0";
    this.index = (this.index + step + count) % count;
    const hit = this.hits[this.index]!;
    term.scrollToLine(Math.max(0, hit.row - Math.floor(term.rows / 2)));
    term.select(hit.col, hit.row, hit.length);
    return `${this.index + 1} / ${count}`;
  }
  close() { this.find(""); this.term?.focus(); }
  dispose() { for (const s of this.subscriptions) s.dispose(); this.hits = []; }
}
