import { canvasProjectId } from "../canvas-reads.js";
import { deviceActors, type DeviceRuntime } from "../engine-service.js";
import { projectName } from "../project.js";
import { canvasIdKey } from "./canvas.js";
import type { PairedDevicePrincipal } from "./daemon.js";

/** Resolve only the projects currently admitted to this account. Paths stay on the Mac. */
export function phoneProjects(runtime: DeviceRuntime, principal: PairedDevicePrincipal, only?: ReadonlySet<string>) {
  const gate = deviceActors(runtime, { sameWorkspace: true });
  gate.admit(principal);
  const key = canvasIdKey(runtime.store);
  const projects = gate.as(principal, () => runtime.managedRepos()).filter(repo => (!only || only.has(repo)) && gate.canSee(principal, repo))
    .map(repo => ({ id: canvasProjectId(repo, key), name: projectName(repo).slice(0, 200), repo }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  // A folder can share its name with another project or with the installation picker.
  // Use the same unambiguous label for the picker, conversation and signed prompt.
  const reserved = new Set(["All projects"]);
  const duplicates = new Set<string>();
  for (const { name } of projects) {
    if (reserved.has(name)) duplicates.add(name);
    reserved.add(name);
  }
  for (const project of projects) {
    if (!duplicates.has(project.name)) continue;
    const base = project.name;
    let n = 2;
    project.name = `${base} · ${project.id.slice(1, 7)}`;
    while (reserved.has(project.name)) project.name = `${base} · ${n++}`;
    reserved.add(project.name);
  }
  return projects;
}
