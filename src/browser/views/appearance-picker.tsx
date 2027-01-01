import { useContext, useEffect, useRef, useState } from "react";
import type { Appearance, Gallery } from "../../appearance.js";
import { FormToken } from "../ui/post-form.js";
import { KActs, KButton, KLinkButton, KSeg } from "../ui/kit/index.js";

async function previewAppearance(value: Appearance, { beginAppearanceChange, applyAppearance, readAppearance }: typeof import("../appearance.js")) {
  const current = beginAppearanceChange();
  const loaded = applyAppearance(value);
  if (loaded === value.theme) return;
  const css = value.theme === "system" ? "" : (await readAppearance(value.theme)).css;
  if (current()) applyAppearance(value, css);
}

export function AppearancePicker({ gallery, firstRun = false }: { gallery: Gallery; firstRun?: boolean }) {
  const csrf = useContext(FormToken);
  const [value, setValue] = useState(gallery.value);
  const [failed, setFailed] = useState<"save" | "preview" | null>(null);
  const [busy, setBusy] = useState(false);
  const latest = useRef(0);
  useEffect(() => {
    const update = (event: Event) => setValue((event as CustomEvent<Appearance>).detail);
    if (!firstRun && !failed) window.addEventListener("toolroll-appearance", update);
    else document.documentElement.setAttribute("data-look-draft", "");
    return () => {
      window.removeEventListener("toolroll-appearance", update);
      document.documentElement.removeAttribute("data-look-draft");
    };
  }, [firstRun, failed]);

  async function choose(next: Appearance, finish = false) {
    const current = ++latest.current;
    setValue(next);
    setFailed(null);
    setBusy(finish);
    try {
      const appearance = await import("../appearance.js");
      if (latest.current !== current) return;
      if (finish) {
        await appearance.saveAppearance(csrf, next);
        location.assign("/welcome");
      } else {
        await Promise.all([previewAppearance(next, appearance), !firstRun && appearance.saveAppearance(csrf, next)]);
      }
    } catch {
      if (latest.current === current) { setFailed(finish || !firstRun ? "save" : "preview"); setBusy(false); }
    }
  }
  const segment = (label: string, key: "scheme" | "interface" | "accent", items: string[]) =>
    <div><h4>{label}</h4><KSeg label={label} items={items.map(label => ({ label, key: label.toLowerCase() }))}
      current={key === "accent" && value.accent === "auto" ? value.theme === "system" ? "system" : "theme" : value[key]}
      onChange={option => void choose({ ...value, [key]: option })} /></div>;

  return <div className="look" inert={busy}>
    <style>{`
.look h4 { font: var(--tr-type-headline); margin: 0 0 var(--tr-space-sm); }
.look-options { display: flex; flex-wrap: wrap; gap: var(--tr-space-md); margin-block: var(--tr-space-md); }
.look-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 128px), 1fr)); gap: var(--tr-space-md); margin-bottom: var(--tr-space-lg); }
.look-grid button { min-width: 0; height: auto; padding: 0; border: 0; background: transparent; color: inherit; font: inherit; cursor: pointer; white-space: normal; }
.look-grid button[aria-checked=true] { font-weight: 600; }
.look-sample { display: grid; grid-template-columns: 1fr auto 10px; gap: 8px; align-items: center; padding: 12px; border-radius: var(--tr-radius-card); margin-bottom: 6px; text-align: left; }
.look-sample b { font: var(--tr-type-title2); }
.look-sample code { padding: 3px 5px; border-radius: var(--tr-radius-sm); font-family: var(--tr-font-mono); }
.look-sample > i { height: 20px; }
.look-sample > span { grid-column: 1/-1; display: flex; height: 12px; }
.look-sample > span i { flex: 1; }
`}</style>
    <div className="look-options">
      {segment("Color scheme", "scheme", ["Auto", "Light", "Dark"])}
      {segment("Interface style", "interface", ["Glass", "Classic"])}
      {segment("Accent", "accent", ["System", value.theme === "system" ? "Ink" : "Theme"])}
    </div>
    <h4>Theme</h4>
    <div className="look-grid" role="radiogroup" aria-label="Theme" onKeyDown={event => {
      const step = ({ ArrowRight: 1, ArrowLeft: -1, ArrowDown: 1, ArrowUp: -1 } as Record<string, number>)[event.key];
      if (!step) return;
      event.preventDefault();
      const buttons = Array.from(event.currentTarget.querySelectorAll("button"));
      const index = buttons.indexOf(event.target as HTMLButtonElement);
      buttons[(index + step + buttons.length) % buttons.length]?.focus();
    }}>
      {gallery.choices.map(({ id, name, light, dark }) => {
        const selected = id === value.theme;
        const color = (i: number) => "light-dark(" + light[i] + "," + dark[i] + ")";
        return <button key={id} type="button" role="radio" aria-checked={selected} tabIndex={selected ? 0 : -1}
          onClick={() => void choose({ ...value, theme: id, accent: selected || value.accent === "system" ? value.accent : "auto" })}>
          <span aria-hidden="true" className="look-sample" style={{ background: color(1), color: color(2) }}>
            <b style={{ color: color(0) }}>Aa</b><code style={{ background: color(3) }}>~/</code><i style={{ background: color(4) }} />
            <span>{light.slice(5).map((_, i) => <i key={i} style={{ background: color(i + 5) }} />)}</span>
          </span>
          {selected && <span aria-hidden="true">✓ </span>}{name}
        </button>;
      })}
    </div>
    {failed && <div role="alert">Couldn’t apply your changes. <KButton label="Try again" onClick={() => void choose(value, firstRun && failed === "save")} /></div>}
    {firstRun && <KActs>
      <KLinkButton href="/welcome?look=later" data-full-load="" label="Later" />
      <KButton variant="primary" label="Continue" onClick={() => void choose(value, true)} />
    </KActs>}
  </div>;
}
