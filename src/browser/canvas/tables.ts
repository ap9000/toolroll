// A single unit per column. Never interpret expressions, guess a unit or turn a gap into zero.
function columnValues(cells: string[]) {
  let unit: string | undefined;
  const values: (number | null)[] = [];
  for (const text of cells) {
    if (!text) { values.push(null); continue; }
    const match = /^([+-]?)([$€£]?)([0-9]+(?:\.[0-9]+)?)(%?)$/.exec(text);
    if (!match || (match[2] && match[4])) return null;
    const amount = Number(match[1]! + match[3]!);
    unit ??= match[2]! + match[4]!;
    if (unit !== match[2]! + match[4]! || Math.abs(amount) > Number.MAX_SAFE_INTEGER) return null;
    values.push(amount);
  }
  return unit === undefined ? null : values;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

// Stable row indexes keep equal amounts in source order. Gaps go last in both directions.
export function tableColumn(labels: string[]) {
  const values = columnValues(labels);
  const order = (direction: "ascending" | "descending" | null) => {
    const indexes = labels.map((_, i) => i);
    if (!direction) return indexes;
    return indexes.sort((a, b) => {
      if (!labels[a] || !labels[b]) return Number(!labels[a]) - Number(!labels[b]);
      const delta = values ? values[a]! - values[b]! : collator.compare(labels[a]!, labels[b]!);
      return direction === "ascending" ? delta : -delta;
    });
  };
  if (!values) return { order, bars: null };
  const numbers = values.map(value => value ?? 0);
  const low = Math.min(0, ...numbers), high = Math.max(0, ...numbers);
  const span = high - low || 1;
  const bars = values.map(value => value === null ? null : {
    start: (Math.min(0, value) - low) / span, width: Math.abs(value) / span,
  });
  return { order, bars };
}

function control(label: string, name: string) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = name;
  button.title = label;
  button.setAttribute("aria-label", label);
  return button;
}

// The Markdown renderer owns the content. Move whole rows so links and evidence stay with their labels.
// Preview replaces its keyed root on text changes, discarding all local sort and chart choices.
export function enhanceTables(root: HTMLElement) {
  for (const table of root.querySelectorAll("table")) {
    const body = table.tBodies[0], header = table.tHead?.rows[0];
    if (!header || !body?.rows.length || header.querySelector(".cv-sort")) continue;
    const rows = Array.from(body.rows);
    const headers = Array.from(header.cells);
    for (const [index, cell] of headers.entries()) {
      const name = cell.textContent.trim() || "column " + (index + 1);
      const cells = rows.map(row => row.cells[index]!);
      const { order, bars } = tableColumn(cells.map(td => td.textContent.trim()));
      if (rows.length > 1) {
        const sort = control("Sort by " + name, "cv-sort");
        if (!cell.querySelector("a,button")) sort.append(...cell.childNodes);
        cell.append(sort);
        sort.onclick = () => {
          const next = cell.ariaSort === "ascending" ? "descending" : cell.ariaSort === "descending" ? null : "ascending";
          for (const other of headers) other.removeAttribute("aria-sort");
          if (next) cell.ariaSort = next;
          const fragment = document.createDocumentFragment();
          for (const i of order(next)) fragment.append(rows[i]!);
          body.append(fragment);
        };
      }
      if (!bars) continue;
      const chart = control("Chart " + name, "cv-chart");
      chart.setAttribute("aria-pressed", "false");
      cell.append(chart);
      chart.onclick = () => {
        const show = chart.getAttribute("aria-pressed") === "false";
        chart.setAttribute("aria-pressed", String(show));
        cells.forEach((td, i) => {
          td.querySelector(".cv-bar")?.remove();
          const value = bars[i];
          if (!show || value == null) return;
          const bar = document.createElement("span");
          bar.className = "cv-bar";
          bar.ariaHidden = "true";
          bar.style.setProperty("--start", value.start * 100 + "%");
          bar.style.setProperty("--width", value.width * 100 + "%");
          td.append(bar);
        });
      };
    }
  }
}
