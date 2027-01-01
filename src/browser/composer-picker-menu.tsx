import type { useComposerPicker } from "./composer-pickers.js";
import { AgentFace } from "./ui/agent-face.js";

export function ComposerPickerMenu({ menu }: { menu: ReturnType<typeof useComposerPicker>["menu"] }) {
  if (!menu) return null;
  return <ul id={menu.id} role="listbox" aria-label={menu.label} className="lc-slash">
    {!menu.items.length && <li aria-disabled="true" role="option">{menu.notice}</li>}
    {menu.items.map((row, index) => {
      const id = menu.id + "-" + index;
      const pin = row.pin;
      return <li key={id} id={id} role="option" aria-selected={id === menu.selected}
        onMouseDown={event => event.preventDefault()} onClick={() => menu.choose(row)}>
        {pin && <AgentFace shape={pin.avatar_shape} color={pin.avatar_color} accessory={pin.avatar_accessory}
          status={pin.status === "paused" ? "waiting" : "unknown"} size={28} badge={false} />}
        <span className="lc-slash-name">{row.label}</span>
        {row.hint && <span className="lc-slash-hint">{row.hint}</span>}
      </li>;
    })}
  </ul>;
}
