import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import ts from "typescript-parser";
import { expect, test } from "vitest";

// A new reader must name its authority here. Checking call arguments catches a hard-coded opt-in even
// in a file that also has a legitimate reader. File marks and helper counts never return records.
test("every live file reader uses the run decision or a command-free projection", () => {
  const slot = new Map<string, number>([
    ["liveLogPath", -1], ["liveSubLogPath", -1], ["legacyLiveLogPath", -1], ["openLiveTrusted", -1],
    ["readLiveWindow", -1], ["readLiveLines", -1], ["readLinesBack", -1], ["mainTailStart", 3], ["readTaskLogSnapshot", -1],
    ["runLiveCommands", 3], ["readMainWindow", 3], ["readChildWindow", 3],
    ["liveWindowLines", 1], ["liveWindowRecords", 1], ["withholdCommands", 1],
    ["parseLiveRecord", 2], ["parseLiveRecords", 2], ["projectLiveText", -1],
  ]);
  const root = fileURLToPath(new URL(".", import.meta.url));
  const candidate = new RegExp(`\\b(${[...slot.keys()].join("|")})\\b`);
  const readers: Record<string, string[]> = {};
  for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (!/\.tsx?$/.test(file) || file.endsWith(".test.ts")) continue;
    const source = readFileSync(join(root, file), "utf8");
    if (!candidate.test(source)) continue;
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
    function visit(node: ts.Node): void {
      if (ts.isImportSpecifier(node) && node.propertyName && slot.has(node.propertyName.text)) {
        throw Error(`Review the renamed live reader in ${file}`);
      }
      if (ts.isVariableDeclaration(node) && node.name.getText(tree) === "read" && node.initializer && ts.isObjectLiteralExpression(node.initializer)) {
        for (const field of node.initializer.properties) {
          if (field.name?.getText(tree) === "commands") (readers[file] ??= []).push(field.getText(tree));
        }
      }
      if (ts.isCallExpression(node)) {
        const name = node.expression.getText(tree).split(".").at(-1)!;
        const index = slot.get(name);
        if (index !== undefined) {
          const arg = node.arguments[index]?.getText(tree);
          (readers[file] ??= []).push(arg === undefined ? name : `${name}(${arg})`);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
  }
  expect(readers).toEqual({
    "agent-pulse.ts": ["runLiveCommands", "runLiveCommands", "readLiveWindow", "liveWindowRecords(previous.commands)", "liveLogPath", "legacyLiveLogPath", "runLiveCommands"],
    "agent-thread/session.ts": ["liveWindowRecords(false)"],
    "agents-live.ts": ["openLiveTrusted"],
    "build-review.ts": ["runLiveCommands"],
    "builder.ts": ["readLiveWindow", "liveWindowLines(true)"],
    "check-display.ts": ["runLiveCommands", "runLiveCommands"],
    "companion/reads.ts": ["runLiveCommands", "commands: runCommands(run.id)", "readChildWindow(read)", "readMainWindow(read)"],
    "live-children-read.ts": ["parseLiveRecord(commands)", "withholdCommands(commands)", "parseLiveRecord(commands)", "parseLiveRecord(commands)", "withholdCommands(commands)", "openLiveTrusted", "readLiveLines"],
    "live-children.ts": ["liveSubLogPath"],
    "live-main-read.ts": ["parseLiveRecord(commands)", "parseLiveRecord(commands)", "openLiveTrusted", "openLiveTrusted", "readLinesBack", "openLiveTrusted", "readLiveLines", "withholdCommands(options.commands)"],
    "live-records.ts": ["parseLiveRecord", "parseLiveRecord(commands)"],
    "live.ts": ["openLiveTrusted", "liveLogPath", "liveLogPath", "liveLogPath", "legacyLiveLogPath", "projectLiveText", 'liveWindowRecords(typeof viewer === "object" && viewer.commands)', "withholdCommands(commands)", "parseLiveRecords(commands)"],
    "operate.ts": ["runLiveCommands(activeRemote() === null)", "readChildWindow({ key, commands, fromStart: true })", "readLiveWindow", "liveWindowRecords(commands)", "readTaskLogSnapshot", "readTaskLogSnapshot", "readTaskLogSnapshot"],
    "peek-cli.ts": ["readLiveWindow", "liveWindowLines({ commands })", "runLiveCommands"],
    "run-efficiency.ts": ["liveLogPath", "legacyLiveLogPath", "liveWindowRecords(commands)", "liveWindowRecords(commands)", "runLiveCommands"],
    "server/agents-live-room.ts": ["openLiveTrusted"],
    "server/engine-api.ts": ['runLiveCommands(who.via === "cookie")', "commands: commands()", "readChildWindow(read)", "readMainWindow(read)", "runLiveCommands"],
    "server/tasks.ts": ["readLiveWindow", "runLiveCommands", "liveWindowRecords(commands)", "liveWindowLines({ commands })"],
    "store.ts": ["runLiveCommands", "runLiveCommands"],
    // `options` and `read` carry the reader's own decision for that run (ConversationAsk.commands), kept in the windows' key.
    "task-conversation.ts": ["readMainWindow(options)", "commands", "mainTailStart(read)"],
  });
});
