// Project the desktop Command equivalents from the same rows the web and TUI use.
import { writeFileSync } from "node:fs";
import { GLOBAL_SHORTCUTS } from "../src/keymap-global.ts";

const routes = { "/": "home", "/tasks/new": "newTask", "/library": "library", "/chat": "chat", "/agents": "agents", "/settings": "settings" };
const rows = GLOBAL_SHORTCUTS.filter(row => row.command).map(({ command, says, web }) => {
  const id = web.kind === "go" ? routes[web.href] : web.kind === "panel" ? web.panel : web.kind;
  if (!id) throw Error("Missing Mac command for " + says);
  return { id, key: command.toLowerCase(), title: says };
});
writeFileSync("mac/Sources/ToolrollApp/CommandKeys.swift", `// Generated from src/keymap-global.ts by node scripts/shortcut-keys.mjs.
enum CommandKey: String, CaseIterable {
    case ${rows.map(row => row.id).join(", ")}

    var definition: (key: String, title: String) {
        switch self {
${rows.map(row => `        case .${row.id}: ("${row.key}", ${JSON.stringify(row.title)})`).join("\n")}
        }
    }
}
`);
