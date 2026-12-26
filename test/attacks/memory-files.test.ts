import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { fixtureRepository } from "../bound-checkout.js";
import { configureMemoryFiles, MANAGED_MEMORY_END, MANAGED_MEMORY_START, MEMORY_SNAPSHOT_REL,
  renderMemorySnapshot, syncProjectMemoryFiles } from "../../src/memory-snapshot.js";
import { addApprover } from "../../src/scope.js";
import { openStore } from "../../src/store.js";

test.each(["never enabled", "marked before preview", "marked after confirmation", "snapshot only",
  "narrowed", "disabled", "damaged setting", "replaced repository"])(
  "checkout files cannot grant memory writes: %s", scenario => {
    const repo = fixtureRepository(realpathSync(mkdtempSync(join(tmpdir(), "memory-files-"))));
    const store = openStore(":memory:");
    const now = new Date(0), actor = "reviewer";
    try {
      addApprover(store, actor, now);
      store.upsertProject(repo, "Example", now);
      const snapshot = join(repo, MEMORY_SNAPSHOT_REL), rule = join(repo, "CLAUDE.md");
      const marked = `${MANAGED_MEMORY_START}\nFrom a branch\n${MANAGED_MEMORY_END}\n`;
      const on = (names: string[]) => {
        const preview = configureMemoryFiles(store, repo, actor, "on", names, null, now);
        expect(preview.files).toEqual([MEMORY_SNAPSHOT_REL, ...names]);
        if (!preview.preview) throw Error("Expected a preview");
        configureMemoryFiles(store, repo, actor, "on", names, preview.digest, now);
      };
      const off = () => configureMemoryFiles(store, repo, actor, "off", [], null, now);
      mkdirSync(join(repo, ".toolroll"));
      writeFileSync(join(repo, "AGENTS.md"), "# Rules");
      if (scenario === "marked before preview") writeFileSync(rule, marked);
      if (scenario === "narrowed") {
        writeFileSync(rule, marked);
        on(["AGENTS.md", "CLAUDE.md"]);
      }
      if (scenario !== "never enabled") on(scenario === "snapshot only" ? [] : ["AGENTS.md"]);
      if (scenario === "disabled") off();
      if (scenario === "replaced repository") {
        renameSync(join(repo, ".git"), join(repo, "previous-git"));
        fixtureRepository(repo);
      }
      if (scenario === "damaged setting") store.recordAction({ at: now.toISOString(), actor, repo, taskId: null,
        runId: null, source: "policy", action: "Project memory files", outcome: "on", detail: "AGENTS.md" });
      const header = "# Toolroll Project Memory\n";
      writeFileSync(snapshot, header);
      writeFileSync(rule, marked);
      writeFileSync(join(repo, "AGENTS.md"), marked);
      store.transact(() => syncProjectMemoryFiles(store, repo));
      const named = scenario.startsWith("marked") || scenario === "narrowed";
      const active = named || scenario === "snapshot only";
      expect(readFileSync(snapshot, "utf8")).toBe(active ? renderMemorySnapshot(store, repo) : header);
      expect(readFileSync(join(repo, "AGENTS.md"), "utf8") !== marked).toBe(named);
      expect(readFileSync(rule, "utf8")).toBe(marked);
      off();
      expect(readFileSync(rule, "utf8")).toBe(marked);
      if (!named) expect(readFileSync(join(repo, "AGENTS.md"), "utf8")).toBe(marked);
      if (!active) expect(readFileSync(snapshot, "utf8")).toBe(header);
    } finally {
      store.close();
      rmSync(repo, { recursive: true, force: true });
    }
  });
