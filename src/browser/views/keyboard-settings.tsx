import { useEffect, useState } from "react";
import { GLOBAL_SHORTCUTS } from "../../keymap-global.js";
import { readBindings, saveBinding, storageKey, type Overrides } from "../bindings.js";
import { KButton, KDisclose, KNote, KNotice } from "../ui/kit/index.js";

const normalize = (text: string) => text.toLowerCase().replace(/(?:command|cmd|ctrl|control)\+?/g, "⌘").replace(/\s+/g, "");

export default function KeyboardSettings({ user }: { user: string }) {
  const [query, filter] = useState("");
  const [keys, update] = useState<Overrides>({});
  const [editing, edit] = useState<string | null>(null);
  const [issue, report] = useState<string | null>(null);
  const [prefix, setPrefix] = useState("");
  useEffect(() => {
    const refresh = (event?: StorageEvent) => {
      if (!event?.key || event.key === storageKey(user)) update(readBindings(user));
    };
    refresh();
    window.addEventListener("storage", refresh);
    return () => window.removeEventListener("storage", refresh);
  }, [user]);
  const start = (id: string | null) => { edit(id); setPrefix(""); report(null); };
  const save = (id: string, next: string) => {
    const error = saveBinding(user, id, next);
    setPrefix("");
    if (error) { edit(id); report(error); return; }
    update(readBindings(user));
    start(null);
  };
  const matches = (...terms: string[]) => terms.some(term => normalize(term).includes(normalize(query)));
  const rows = GLOBAL_SHORTCUTS.filter(row => matches(row.says, keys[row.keys] ?? row.keys, row.command ? "⌘" + row.command : ""));
  const terminal = GLOBAL_SHORTCUTS.filter(row => typeof row.tui === "string" && matches("Terminal", row.says, row.keys));
  const questions = matches("Needs you", "Choose an answer", "123456789", "Save & next", "Space", "Enter", "Escape");
  return <section className="key-settings" aria-label="Keyboard Shortcuts">
    <input type="search" className="k-input" aria-label="Search shortcuts" placeholder="Action or shortcut" value={query}
      onChange={e => { filter(e.target.value); start(null); }} />
    <KNote>Choose a key to change it for your account in this browser. The ⌘ keys are defaults for Mac and installed web apps.</KNote>
    {!rows.length && !questions && !terminal.length && <KNote>No matching shortcuts.</KNote>}
    {rows.map(({ keys: id, says, command }) => <div className="key-row" key={id}>
      <span>{says}</span>
      {editing === id ? <>
        <input autoFocus readOnly className="k-input" value={prefix} placeholder="Press a key" aria-label={`New shortcut for ${says}`}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.keyCode === 229 || event.repeat || ["Tab", "Shift", "Meta", "Control", "Alt"].includes(event.key)) return;
            if (event.metaKey || event.ctrlKey || event.altKey) { report("Use a letter without Command, Control or Alt."); return; }
            event.preventDefault();
            if (event.key === "Escape") start(null);
            else if (!prefix && event.key === "g") setPrefix("g ");
            else save(id, prefix + event.key);
          }} />
        <KButton variant="ghost" label="Cancel" onClick={() => start(null)} />
        {issue && <KNotice>{issue}</KNotice>}
      </> : <>
        {command && <kbd>⌘{command}</kbd>}
        <KButton variant="ghost" label={keys[id] ?? id} aria-label={`Change ${says}, ${keys[id] ?? id}`} onClick={() => start(id)} />
        {keys[id] && <KButton variant="ghost" label="Reset" aria-label={`Reset ${says}`} onClick={() => save(id, id)} />}
      </>}
    </div>)}
    {questions && <KDisclose summary="Needs you" open={!!query}>
      <KNote>Press 1–9 to choose an answer, Space or Enter to save and move on, or Escape to close the choices.</KNote>
    </KDisclose>}
    {!!terminal.length && <KDisclose summary="Terminal defaults" open={!!query}>
      {terminal.map(row => <div className="key-row" key={row.keys}><span>{row.says}</span><kbd>{row.keys}</kbd></div>)}
    </KDisclose>}
  </section>;
}
