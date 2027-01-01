// Cadence's spreadsheet-to-pipe-table interaction. Keep the Markdown compact instead of
// padding an entire column to the width of its longest cell.
export function pastedTable(plain: string): string | null {
  if (!plain.includes("\t") || !/[\r\n]/.test(plain) || /["`]/.test(plain) || plain.length > 64_000) return null;
  const rows = plain.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n").map(line => line.split("\t"));
  const header = rows[0]!;
  if (rows.length < 2 || header.length < 2 || header.length > 100 || rows.length * header.length > 20_000 || rows.some(row => row.length !== header.length)) return null;
  // Keep spreadsheet text literal. Never turn a cell into a Page reference or embedded content.
  const row = (cells: string[]) => "| " + cells.map(cell =>
    cell.trim().replace(/[\\|*_>~[\]]/g, "\\$&")
  ).join(" | ") + " |";
  const lines = rows.map(row);
  lines.splice(1, 0, row(header.map(() => "---")));
  if (lines.some(line => line.length > 5_000)) return null;
  return lines.join("\n");
}

export function formatSelection(field: HTMLTextAreaElement, style: "bold" | "italic" | "heading" | "table") {
  const { selectionStart: from, selectionEnd: to, value } = field;
  const selected = value.slice(from, to);
  const before = value.slice(0, from), after = value.slice(to);
  const prefix = before && !before.endsWith("\n") ? "\n" : "";
  if (style === "table") {
    const text = (selected && pastedTable(selected)) || "| Column 1 | Column 2 |\n| --- | --- |\n|  |  |";
    return { text: prefix + text + (after.startsWith("\n") ? "" : "\n"), start: prefix.length + 2, length: selected ? 0 : 8 };
  }
  const marker = style === "heading" ? prefix + "## " : style === "bold" ? "**" : "*";
  const end = style === "heading" ? (after && !after.startsWith("\n") ? "\n" : "") : marker;
  return { text: marker + selected + end, start: marker.length, length: selected.length };
}
