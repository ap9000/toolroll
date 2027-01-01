/** One shape of a 24×24 stroke icon: its element and attributes (data, so each side draws it with its own escaping). */
export type IconShape = readonly ["path", { readonly d: string }] | readonly ["circle", { readonly cx: number; readonly cy: number; readonly r: number }] | readonly ["rect", { readonly x: number; readonly y: number; readonly width: number; readonly height: number; readonly rx: number }];
const path = (d: string): IconShape => ["path", { d }];
const circle = (cx: number, cy: number, r: number): IconShape => ["circle", { cx, cy, r }];
/** The icons the kit draws (lucide shapes + filled-circle status glyphs). */
export const KIT_ICONS = {
  "status-working": [circle(12, 12, 10), circle(7.5, 12, 1.5), circle(12, 12, 1.5), circle(16.5, 12, 1.5)],
  "status-needs": [circle(12, 12, 10), path("M9.3 9.4a2.7 2.7 0 0 1 5.3.8c0 1.8-2.6 2.4-2.6 3.8"), circle(12, 17, 1.3)],
  "status-error": [circle(12, 12, 10), path("M12 6.8 6.8 16h10.4L12 6.8z"), path("M12 10.2v2.4 M12 14.3h.01")],
  "status-done": [circle(12, 12, 10), path("m8 12.3 2.7 2.7 5.3-5.6")],
  "alert-circle": [circle(12, 12, 10), path("M12 7v6 M12 17h.01")],
  "check-circle": [circle(12, 12, 10), path("m7 12 3 3 7-7")],
  "x-circle": [circle(12, 12, 10), path("m8 8 8 8 M16 8l-8 8")],
  "minus-circle": [circle(12, 12, 10), path("M8 12h8")],
  "pause-circle": [circle(12, 12, 10), path("M9 9v6 M15 9v6")],
  "loader-circle": [circle(12, 12, 10)],
  clock: [circle(12, 12, 10), path("M12 6v6l4 2")],
  chat: [path("M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z")],
  // The app shell's destinations (the rail and the phone menu) and its New task pen.
  home: [path("m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM9 22V12h6v10")],
  tasks: [path("m3 17 2 2 4-4"), path("m3 7 2 2 4-4M13 6h8M13 12h8M13 18h8")],
  flows: [["rect", { x: 3, y: 3, width: 8, height: 8, rx: 2 }], path("M7 11v4a2 2 0 0 0 2 2h4"), ["rect", { x: 13, y: 13, width: 8, height: 8, rx: 2 }]],
  agents: [path("M12 8V4H8"), ["rect", { x: 4, y: 8, width: 16, height: 12, rx: 2 }], path("M2 14h2M20 14h2M15 13v2M9 13v2")],
  projects: [path("M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z")],
  settings: [path("M21 4h-7M10 4H3M21 12h-9M8 12H3M21 20h-5M12 20H3M14 2v4M8 10v4M16 18v4")],
  pen: [path("M21.17 6.81a1 1 0 0 0-3.99-3.99L3.84 16.17a2 2 0 0 0-.5.83l-1.32 4.35a.5.5 0 0 0 .62.62l4.35-1.32a2 2 0 0 0 .83-.5z")],
  arrow: [path("M5 12h14"), path("m12 5 7 7-7 7")],
  sort: [path("m21 16-4 4-4-4M17 20V4"), path("m3 8 4-4 4 4M7 4v16")],
  plus: [path("M12 5v14M5 12h14")],
  send: [path("M12 19V5"), path("m5 12 7-7 7 7")],
  stop: [["rect", { x: 6, y: 6, width: 12, height: 12, rx: 2 }]],
  x: [path("M18 6 6 18"), path("m6 6 12 12")],
  back: [path("m15 18-6-6 6-6")],
  menu: [path("M4 6h16M4 12h16M4 18h16")],
  search: [circle(11, 11, 7), path("m20 20-3.5-3.5")],
  chevron: [path("m6 9 6 6 6-6")],
  check: [path("M20 6 9 17l-5-5")],
  alert: [circle(12, 12, 9), path("M12 8v4M12 16h.01")],
  more: [circle(5, 12, 1), circle(12, 12, 1), circle(19, 12, 1)],
  file: [path("M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5")],
  // Wave C (flows): the canvas's zoom bar and the flow page's tools.
  minus: [path("M5 12h14")],
  fit: [path("M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7")],
  bolt: [path("M13 2 4 14h7l-1 8 9-12h-7z")],
  code: [path("m16 18 6-6-6-6"), path("m8 6-6 6 6 6")],
  // The Settings groups' icons (wave D; SETTINGS_GROUP_ICONS).
  sun: [circle(12, 12, 4), path("M12 2v2M12 20v2"), path("m4.93 4.93 1.41 1.41"), path("m17.66 17.66 1.41 1.41M2 12h2M20 12h2"), path("m6.34 17.66-1.41 1.41"), path("m19.07 4.93-1.41 1.41")],
  cpu: [["rect", { x: 4, y: 4, width: 16, height: 16, rx: 2 }], ["rect", { x: 9, y: 9, width: 6, height: 6, rx: 1 }], path("M15 2v2M15 20v2M2 15h2M2 9h2M20 15h2M20 9h2M9 2v2M9 20v2")],
  bell: [path("M10.27 21a2 2 0 0 0 3.46 0"), path("M3.26 15.33A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.67C19.41 13.96 18 12.5 18 8A6 6 0 0 0 6 8c0 4.5-1.41 5.96-2.74 7.33")],
  shield: [path("M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z")],
  folder: [path("M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z")],
  people: [path("M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"), circle(9, 7, 4), path("M22 21v-2a4 4 0 0 0-3-3.87"), path("M16 3.13a4 4 0 0 1 0 7.75")],
  coin: [circle(12, 12, 10), path("M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8M12 18V6")],
  monitor: [["rect", { x: 2, y: 3, width: 20, height: 14, rx: 2 }], path("M8 21h8M12 17v4")],
  keyboard: [["rect", { x: 2, y: 5, width: 20, height: 14, rx: 2 }], path("M6 9h.01M10 9h.01M14 9h.01M18 9h.01M6 13h.01M10 13h.01M14 13h.01M18 13h.01M8 16.5h8")],
  list: [path("M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01")],
  board: [["rect", { x: 3, y: 3, width: 18, height: 18, rx: 2 }], path("M9 3v18M15 3v18")],
  panel: [["rect", { x: 3, y: 3, width: 18, height: 18, rx: 2 }], path("M15 3v18")],
  server: [["rect", { x: 2, y: 2, width: 20, height: 8, rx: 2 }], ["rect", { x: 2, y: 14, width: 20, height: 8, rx: 2 }], path("M6 6h.01M6 18h.01")],
} as const satisfies Record<string, readonly IconShape[]>;
export type KitIcon = keyof typeof KIT_ICONS;

/** Presentation attributes inside the symbol inherit the instance's ink through the use shadow tree. */
export function symbolShapes(name: KitIcon) {
  const fillable = name === "alert-circle" || name === "check-circle" || name === "x-circle"
    || name === "status-working" || name === "status-needs" || name === "status-error" || name === "status-done";
  return KIT_ICONS[name].map(([tag, attrs], index) => {
    if (fillable && index > 0) {
      if (tag === "circle") return [tag, { ...attrs, fill: "var(--k-i-cutout, currentColor)", stroke: "none" }] as const;
      return [tag, { ...attrs, fill: "none",
        stroke: "var(--k-i-cutout, currentColor)", "stroke-width": "var(--k-i-weight, 2.2)" }] as const;
    }
    return [tag, attrs] as const;
  });
}
