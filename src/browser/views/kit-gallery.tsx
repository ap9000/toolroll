import { useState, type ReactNode } from "react";
import { HEADLINES } from "../../task-status.js";
import { THEMES, VOCABULARY } from "../../design/vocabulary.js";
import { createLazyStyleLoader } from "../lazy-style.js";
import * as kit from "../ui/kit/index.js";

declare const __SO_KIT_GALLERY_CSS__: string | undefined;
export const ensureStyles = createLazyStyleLoader(
  () => typeof __SO_KIT_GALLERY_CSS__ === "string" ? __SO_KIT_GALLERY_CSS__ : "", 2_000,
);

const schemes = ["Auto", "Light", "Dark"].map(label => ({
  key: label.toLowerCase(), label, href: "/kits?theme=" + label.toLowerCase(),
}));

function OverlayExample({ dock = false }: { dock?: boolean }) {
  const [trigger, setTrigger] = useState<HTMLElement | null>(null);
  return <>
    {dock
      ? <kit.KDockNeeds count={1} saturated={false} label="Review plan" onOpen={event => setTrigger(event.currentTarget)} />
      : <kit.KButton label="Open sheet" onClick={event => setTrigger(event.currentTarget)} />}
    {trigger && <kit.KOverlay title="Plan details" kind="sheet" trigger={trigger} onClose={() => setTrigger(null)}>
      <kit.KFacts rows={[["Project", "Bookshop"], ["Files", "2"]]} />
    </kit.KOverlay>}
  </>;
}

function ComposerExample() {
  const [value, setValue] = useState("Keep the search field visible on small screens.");
  return <kit.KComposer id="example-feedback" label="Example feedback" value={value} onChange={setValue}
    sendDisabled onSend={() => {}} note="Example only. Messages stay here." />;
}

function FilterExample() {
  const [value, setValue] = useState("");
  return <kit.KFilter label="Find a task" value={value} onChange={setValue} />;
}

const views = [
  { key: "list", label: "List", href: "#KRow" },
  { key: "board", label: "Board", href: "#KBoard" },
];

function SwitchExample() {
  const [on, setOn] = useState(true);
  return <kit.KSwitch label="Show dates" on={on} onChange={setOn} />;
}

function Choice({ kind }: { kind: "tabs" | "segments" | "radios" }) {
  const [current, setCurrent] = useState("list");
  const props = { label: "View", current, onChange: setCurrent, items: views.map(({ key, label }) => ({ key, label })) };
  if (kind === "radios") return <kit.KRadios legend="View" name="sample" current={current} onChange={setCurrent}
    items={views.map(({ key, label }) => ({ value: key, label }))} />;
  return kind === "tabs" ? <kit.KTabs {...props} /> : <kit.KSeg {...props} />;
}

const card = <kit.KCard href="#KWork" title="Fix search on phones" meta="Bookshop" />;
const links = { items: views, label: "View examples", current: "" };

// The inventory test walks the actual exports. Examples never post, open a password field or poll a run.
export const samples: Record<string, ReactNode> = {
  KButton: <kit.KActs><kit.KButton label="Show steps" variant="primary" onClick={() => { location.hash = "KSteps"; }} /><kit.KButton label="Cancel" disabled />
    <kit.KButton label="Remove" variant="danger" disabled /></kit.KActs>,
  KLinkButton: <kit.KLinkButton href="#KWork" label="View thread" />,
  KActs: <kit.KActs><kit.KButton label="Save" busy="Saving…" disabled /><kit.KButton variant="ghost" label="Undo" disabled /></kit.KActs>,
  KApprove: <kit.KApprove kind="none" primary={false} label="Preview approval" terms="Example only"
    facts={{ passwordless: false, remembered: false }} onApprove={async () => "Preview only. Nothing changed."} />,
  KSlots: <kit.KSlots status="Plan ready" text="Fix search on phones." acts={<kit.KLinkButton href="#KSteps" label="Review plan" />} terms="Two files" />,
  KComposer: <ComposerExample />,
  KOverlay: <OverlayExample />,
  KIcon: <kit.KIcon name="search" />,
  KCount: <><kit.KCount n={0} /> <kit.KCount n={12} /></>,
  KChip: <kit.KChip word="Offline" />,
  KStatus: <kit.KStatus status="running" />,
  KHeadlineChip: <div className="gallery-marks">{HEADLINES.map(word => <kit.KHeadlineChip key={word} headline={word} />)}</div>,
  RowStatusGlyph: <div className="gallery-marks">{Object.values(VOCABULARY.status).map(({ word }) => <span key={word}><kit.RowStatusGlyph tone="" word={word} /> {word}</span>)}</div>,
  KNotice: <kit.KNotice>Couldn’t save the draft. Try again.</kit.KNotice>,
  KInfoLine: <kit.KInfoLine>Draft saved</kit.KInfoLine>,
  KNote: <kit.KNote>Last edited yesterday</kit.KNote>,
  KEmpty: <kit.KEmpty title="No results" text="Try a shorter search." />,
  KNotFound: <kit.KNotFound path="/example" />,
  KField: <kit.KField label="Page title" error="Enter a title.">{({id,describedBy,invalid}) =>
    <kit.KInput id={id} aria-describedby={describedBy} aria-invalid={invalid} />}</kit.KField>,
  KFormRow: <kit.KFormRow label="Time zone">Pacific</kit.KFormRow>,
  KInput: <kit.KInput aria-label="Task" defaultValue="Fix search on phones" />,
  KTextarea: <kit.KTextarea aria-label="Notes" defaultValue="Keep the search field visible when the keyboard opens." />,
  KSelect: <kit.KSelect aria-label="Project" items={["Bookshop", "Library"]} />,
  KSwitch: <SwitchExample />,
  KSwitchInput: <kit.KSwitchInput label="Show completed" disabled />,
  KRadios: <Choice kind="radios" />,
  KFilter: <FilterExample />,
  KSeg: <Choice kind="segments" />,
  KLinkSeg: <kit.KLinkSeg {...links} />,
  KTabs: <Choice kind="tabs" />,
  KLinkTabs: <kit.KLinkTabs {...links} />,
  KPageHeader: <kit.KPageHeader title="Library" />,
  KPhoneHeader: <kit.KPhoneHeader title="Chat" />,
  KDocHeader: <kit.KDocHeader title="Search notes" />,
  KDoc: <kit.KDoc>Search results now include book titles and authors.</kit.KDoc>,
  KDisclose: <kit.KDisclose summary="Changes">Two files changed</kit.KDisclose>,
  KGroup: <kit.KGroup label="Working" count={<kit.KCount n={2} />} />,
  KRow: <kit.KRow chip={<kit.RowStatusGlyph tone="live" />} title="Keep the search field visible when reading a long list of book titles on a phone" desc="Bookshop" meta="2 min" />,
  KFacts: <kit.KFacts rows={[["Files", 2], ["Checks", "Passed"]]} />,
  KNeedsPanel: <kit.KNeedsPanel items={[{ title: "Review the search changes", text: "Two files changed" }]} />,
  KSteps: <kit.KSteps steps={[{label:"Plan",state:"done"},{label:"Build",state:"live"},{label:"Review",state:"todo"}]} />,
  KStepRows: <kit.KStepRows rows={[{key:"check",label:"Checks",mark:"stuck",sentence:"One test failed."}]} />,
  KTiming: <kit.KTiming rows={[{ name:"Build", st:"ok", start:0, dur:30 }, { name:"Checks", st:"bad", start:30, dur:12 }]} />,
  KCard: card,
  KBoardCol: <kit.KBoardCol on label="Done" empty="No completed tasks" />,
  KBoard: <kit.KBoard label="Tasks"><kit.KBoardCol on label="Working" empty="No tasks">{card}</kit.KBoardCol></kit.KBoard>,
  KDock: <kit.KDock><kit.KButton label="Continue" disabled /></kit.KDock>,
  KDockNeeds: <OverlayExample dock />,
  KSettingsShell: <kit.KSettingsShell group="hub" title="Settings"><kit.KNote>Bookshop</kit.KNote></kit.KSettingsShell>,
  KWork: <kit.KWork id="sample-thread" title="Search" who="Lead">I updated the results list.</kit.KWork>,
  KWorkConversation: <kit.KWorkConversation url={null} live={false} rememberView={false} />,
  KWorkRecords: <kit.KWorkRecords live={false} conversation={{ ...kit.emptyConversation(null), state:"ready",
    items:[{ key:"sample",kind:"say",at:"2026-12-12T12:00:00Z",lines:["Search now includes authors."] }] }} />,
  KWorkSubagents: <kit.KWorkSubagents runId={null} live={false}
    snapshot={[{ s:1, desc:"Check the search results", ended:true, ok:true, open:[], lines:[] }]} />,
};

export function KitGallery({ theme }: { theme: "auto" | "light" | "dark" }) {
  return <div className="kit-gallery" data-kit-page="" data-scheme={theme}>
    <header><h1>Kit gallery</h1><kit.KLinkSeg label="Gallery appearance" items={schemes} current={theme} /></header>
    <h2>Themes</h2>
    <div className="gallery-themes">{THEMES.map(({ id, name }) => <figure key={id}>
      <div data-theme={id} className="gallery-terminal">
        <div aria-hidden="true"><b>Aa</b> <code>~/</code> <i /></div>
        <span className="gallery-swatches" aria-label="16 terminal colors" role="img">
          {Array.from({length:16}, (_,i) => <span key={i} style={{backgroundColor:`var(--tr-terminal-ansi-${i})`}} />)}
        </span>
      </div>
      <figcaption>{name}</figcaption>
    </figure>)}</div>
    <h2>Components</h2>
    {Object.entries(samples).map(([name,example]) => <section key={name} id={name} className="gallery-example">
      <h3>{name}</h3><div>{example}</div>
    </section>)}
  </div>;
}
