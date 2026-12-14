import { vi } from "vitest";
import { fixture, term } from "./computer-use.js";
import * as broker from "../src/tool-broker.js";
import { catalogTool, prepareRunTools, toolDigest, validateToolSpec } from "../src/project-tools.js";

export async function computerTools() {
  const f = fixture(term, (store, repo) => {
    for (const input of [catalogTool("figma-desktop")!, validateToolSpec({ name: "hub", command: "fake-hub" })]) {
      const spec = validateToolSpec(input);
      store.addProjectTool({ name: spec.name, repo, specJson: JSON.stringify(spec), digest: toolDigest(spec), by: "alex", source: "test" }, new Date());
      store.recordProjectToolTest(repo, spec.name, JSON.stringify({ ok: true, tools: ["get_metadata","send_file","delete_design"] }));
    }
  });
  const start = vi.spyOn(broker, "startToolBroker").mockResolvedValue({
    token: "fake", port: 4000, url: name => "http://127.0.0.1:4000/mcp/" + name, pids: () => [], close: () => {},
  });
  const launch = await prepareRunTools(f.store, f.launch.runId, "codex", {
    phase: "build", now: f.now, containment: { platform: "darwin", fence: "macos-sandbox" },
  });
  return { ...f, bind: launch.bindComputerNetwork!, tools: start.mock.calls[0]![0], record: f.store.runTools(f.launch.runId), cleanup: launch.cleanup };
}
