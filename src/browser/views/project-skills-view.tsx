/**
 * Settings → Skills, this project's own skills (project-skills.ts): add one (paste, a public GitHub folder or a local
 * folder) to the project's library, review its source, turn it on or off here, test it as a report task, and restore
 * an earlier selection. Each skill says the one status new tasks in this project get from it.
 */
import React, { useRef, useState } from "react";
import { KActs, KButton, KChip, KDisclose, KFacts, KFormRow, KInput, KNote, KNotice, KSelect, KTextarea } from "../ui/kit/index.js";
import { KCode, KSettingsRecord, KSettingsSection, PostButton, HiddenPostForm } from "./settings-form.js";
import type { ProjectSkillCard, ProjectSkillsData, SkillCardData } from "./settings-types.js";

/** A skill's package: where it came from, its size, its SKILL.md, its files. */
function SkillSource({ skill }: { skill: SkillCardData }) {
  return <>
    <KFacts rows={[["Source", <>{skill.source} · <KCode>{skill.sha.slice(0, 10)}</KCode></>], ["Size", skill.size]]} />
    <pre className="k-scode">{skill.skillMd}</pre>
    <KDisclose summary="Package files"><ul className="k-note">{skill.files.map(file => <li key={file} className="k-mono">{file}</li>)}</ul></KDisclose>
  </>;
}

type Ready = Extract<ProjectSkillsData, { problem: null }>;

function SkillRecord({ skill, data, base }: { skill: ProjectSkillCard; data: Ready; base: Record<string, string> }) {
  const manage = data.canManage;
  const testing = data.draft["sha"] === skill.sha;
  return <KSettingsRecord id={`skill-${skill.sha}`} title={<><span>{skill.name}</span><KChip word={skill.status.word} tone={skill.status.tone} /></>} sub={skill.description}>
    {skill.requirements ? <KNote>{`Requires: ${skill.requirements}. Availability is checked when the agent tests or uses it.`}</KNote> : null}
    {skill.warnings.map(warning => <KNote key={warning}>{warning}</KNote>)}
    <KDisclose summary="Review skill" open={data.focus === skill.sha}>
      <SkillSource skill={skill} />
      {manage ? <HiddenPostForm action="/settings/skills/change" hiddenFields={{ ...base, action: skill.enabled ? "disable" : "enable", sha: skill.sha }}>
        {skill.replaced ? <KNote>Replaces the enabled version of this skill for new tasks.</KNote> : null}
        <KActs><KButton sm type="submit" label={skill.enabled ? "Disable skill" : "Enable skill"} /></KActs>
      </HiddenPostForm> : null}
    </KDisclose>
    {manage ? <KDisclose summary="Test skill" open={testing}>
      <HiddenPostForm action="/settings/skills/change" hiddenFields={{ ...base, action: "test", sha: skill.sha, nonce: skill.nonce }}>
        <KNote>{`${data.agent}. Runs the sample as a report task through the normal approval: it reads the project, and a report that changes a file fails with nothing kept.`}</KNote>
        <KFormRow label="Sample request" hint="The report shows what worked and what needs tools or permission. Enabled status alone does not prove use." variant="top">
          <KTextarea id={`skill-sample-${skill.sha.slice(0, 12)}`} name="sample" rows={3} defaultValue={testing ? data.draft["sample"] ?? "" : ""} required maxLength={800}
            placeholder="Review this project’s home page and suggest three clearer button labels." aria-label="Sample request" />
        </KFormRow>
        <KActs><KButton sm type="submit" label="Create test" /></KActs>
      </HiddenPostForm>
    </KDisclose> : null}
  </KSettingsRecord>;
}

const FOLDER_LIMITS = { files: 64, total: 1_048_576, each: 262_144 };

/** Add a skill: paste SKILL.md, a public GitHub folder, or a local folder (its files packed here, then posted). */
function AddSkill({ base, draft, open }: { base: Record<string, string>; draft: Readonly<Record<string, string>>; open: boolean }) {
  const [method, setMethod] = useState(draft["method"] ?? "paste");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const prepared = useRef(false);
  const files = useRef<HTMLInputElement>(null);
  const packed = useRef<HTMLInputElement>(null);
  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    if (method !== "folder") return;
    if (prepared.current) { prepared.current = false; return; }
    event.preventDefault();
    const form = event.currentTarget;
    setError(null);
    setBusy(true);
    try {
      const chosen = Array.from(files.current?.files ?? []);
      if (chosen.length === 0 || chosen.length > FOLDER_LIMITS.files || chosen.reduce((n, f) => n + f.size, 0) > FOLDER_LIMITS.total || chosen.some(f => f.size > FOLDER_LIMITS.each)) {
        throw new Error("Choose one skill folder with up to 64 files and 1 MB total.");
      }
      const out: { path: string; base64: string }[] = [];
      for (const file of chosen) {
        const parts = file.webkitRelativePath.split("/");
        parts.shift();
        const bytes = new Uint8Array(await file.arrayBuffer());
        let binary = "";
        for (const byte of bytes) binary += String.fromCharCode(byte);
        out.push({ path: parts.join("/"), base64: btoa(binary) });
      }
      if (packed.current) packed.current.value = JSON.stringify(out);
      prepared.current = true;
      setBusy(false);
      form.requestSubmit();
    } catch (problem) {
      setError(problem instanceof Error && problem.message ? problem.message : "The folder could not be read. Select it again.");
      setBusy(false);
    }
  };
  return <KDisclose summary="Add a skill" open={open}>
    <HiddenPostForm action="/settings/skills/import" hiddenFields={base} data-skill-import="" onSubmit={event => { void submit(event); }}>
      <KFormRow label="Add from">
        <KSelect id="skill-method" name="method" aria-label="Add from" data-skill-method="" value={method} onChange={event => setMethod(event.target.value)}
          items={[["paste", "Paste SKILL.md"], ["github", "GitHub folder"], ["folder", "Local folder"]]} />
      </KFormRow>
      <div data-skill-input="paste" hidden={method !== "paste"}>
        <KFormRow label="SKILL.md" variant="top">
          <KTextarea id="skill-content" name="content" rows={8} defaultValue={draft["content"] ?? ""} maxLength={24576} disabled={method !== "paste"}
            placeholder={"---\nname: design-review\ndescription: Review interface copy and layout.\n---\nWrite your instructions here."} aria-label="SKILL.md" />
        </KFormRow>
      </div>
      <div data-skill-input="github" hidden={method !== "github"}>
        <KFormRow label="Public GitHub folder" variant="wide">
          <KInput id="skill-url" name="url" type="url" defaultValue={draft["url"] ?? ""} disabled={method !== "github"} placeholder="https://github.com/owner/repo/tree/main/skills/review" aria-label="Public GitHub folder" />
        </KFormRow>
      </div>
      <div data-skill-input="folder" hidden={method !== "folder"}>
        <KFormRow label="Skill folder" hint="Choose the folder containing SKILL.md. Up to 64 files, 1 MB total.">
          <input ref={files} className="k-input" id="skill-folder" type="file" multiple data-skill-folder="" aria-label="Skill folder" disabled={method !== "folder"}
            {...{ webkitdirectory: "" }} />
        </KFormRow>
        <input ref={packed} type="hidden" name="files" defaultValue="" />
      </div>
      <KNote>Added to your library first. Review its source and requirements before enabling it.</KNote>
      {error === null ? null : <p className="k-err" data-skill-error="" role="alert">{error}</p>}
      <KActs><KButton variant="outline" type="submit" label="Add to library" disabled={busy} /></KActs>
    </HiddenPostForm>
  </KDisclose>;
}

export function ProjectSkillsSection({ data }: { data: ProjectSkillsData }) {
  const [query, setQuery] = useState("");
  if (data.problem !== null) return <KNotice>{data.problem}</KNotice>;
  const base = { repo: data.repo, identity: data.identity, revision: String(data.revision) };
  const wanted = query.trim().toLowerCase();
  const shown = data.groups.filter(group => wanted === "" || group.query.toLowerCase().includes(wanted));
  return <KSettingsSection id="library" title="Library"
    lead={`${data.active ? `${data.active} skill${data.active === 1 ? "" : "s"} reach${data.active === 1 ? "es" : ""} new tasks in this project.` : "No skills reach new tasks in this project."} Active tasks keep their saved versions.`}>
    {data.canManage ? <AddSkill base={base} draft={data.draft} open={Boolean(data.draft["method"])} /> : null}
    {data.groups.length > 5 ? <>
      <KFormRow label="Search library" variant="wide">
        <KInput id="skill-search" name="skill-search" type="search" data-skill-search="" placeholder="Name or description" aria-label="Search library" value={query} onChange={event => setQuery(event.target.value)} />
      </KFormRow>
      {shown.length === 0 ? <p className="k-note" data-skill-no-matches="">No matching skills.</p> : null}
    </> : null}
    {data.groups.length === 0 ? <KNote>Your library is empty. Add a skill to review and enable it here.</KNote>
      : data.groups.map(group => <div key={group.name} data-skill-group="" data-skill-query={group.query} hidden={!shown.includes(group)}>
        <SkillRecord skill={group.primary} data={data} base={base} />
        {group.older.length ? <KDisclose summary={`Other versions (${group.older.length})`}>{group.older.map(one => <SkillRecord key={one.sha} skill={one} data={data} base={base} />)}</KDisclose> : null}
      </div>)}
    {data.history.length ? <KDisclose summary="Change history">{data.history.map(one => <KSettingsRecord key={one.revision} title={`Selection ${one.revision}`} sub={one.enabled} when={`${one.actor} · ${one.at}`}
      action={data.canManage && !one.current ? <PostButton action="/settings/skills/change" fields={{ ...base, action: "restore", restore: String(one.revision) }} label="Restore selection" /> : <KNote>Current selection</KNote>} />)}</KDisclose> : null}
  </KSettingsSection>;
}
