#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tsImport } from "tsx/esm/api";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RUST_MODELS_PATH = resolve(ROOT, "tui/crates/toolroll-api/src/models.rs");
const RUST_DIGEST_PATH = resolve(ROOT, "tui/crates/toolroll-api/src/contract-digest.txt");
const SWIFT_MODELS_PATH = resolve(ROOT, "swift/ToolrollShared/Sources/ToolrollShared/EngineAPIModels.swift");

function parseArgs(argv) {
  let target = "all";
  let check = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check") {
      check = true;
    } else if (arg === "--target") {
      const next = argv[++i];
      if (!next) {
        console.error("missing value for --target");
        process.exit(2);
      }
      target = next;
    } else if (arg.startsWith("--target=")) {
      target = arg.slice("--target=".length);
    } else {
      console.error(`unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  if (target !== "all" && target !== "rust" && target !== "swift") {
    console.error(`invalid --target "${target}" (expected all, rust, or swift)`);
    process.exit(2);
  }
  return { target, check };
}

function unwrapNullable(raw) {
  if (!raw || typeof raw !== "object") return { schema: raw, nullable: false };
  if (Array.isArray(raw.anyOf) && raw.anyOf.length === 2 && raw.anyOf.some(x => x?.type === "null")) {
    const inner = raw.anyOf.find(x => x?.type !== "null");
    return { schema: inner, nullable: true };
  }
  if (Array.isArray(raw.type) && raw.type.includes("null")) {
    const rest = raw.type.filter(t => t !== "null");
    const next = { ...raw, type: rest.length === 1 ? rest[0] : rest };
    return { schema: next, nullable: true };
  }
  return { schema: raw, nullable: false };
}

function toSnakeCase(name) {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
}

function toCamelCase(raw) {
  const parts = raw.split(/[-_]/).filter(Boolean);
  if (parts.length === 0) return raw;
  return parts[0] + parts.slice(1).map(p => p.charAt(0).toUpperCase() + p.slice(1)).join("");
}

function toPascalCase(raw) {
  return raw
    .split(/[-_]/)
    .filter(Boolean)
    .map(p => p.charAt(0).toUpperCase() + p.slice(1))
    .join("");
}

function escapeSwiftIdent(name) {
  const reserved = new Set([
    "associatedtype", "class", "deinit", "enum", "extension", "fileprivate", "func", "import",
    "init", "inout", "internal", "let", "open", "operator", "private", "precedencegroup",
    "protocol", "public", "rethrows", "static", "struct", "subscript", "typealias", "var",
    "break", "case", "catch", "continue", "default", "defer", "do", "else", "fallthrough",
    "for", "guard", "if", "in", "repeat", "return", "throw", "switch", "where", "while",
    "as", "Any", "false", "is", "nil", "self", "Self", "super", "throws", "true", "try",
  ]);
  return reserved.has(name) ? `\`${name}\`` : name;
}

function normalizeSchemaShape(s) {
  if (!s || typeof s !== "object") return s;
  if (Array.isArray(s)) return s.map(normalizeSchemaShape);
  const out = {};
  for (const key of Object.keys(s).sort()) {
    if (key === "description") continue;
    out[key] = normalizeSchemaShape(s[key]);
  }
  return out;
}

// Canonical type name mappings by JSON Schema path (from `engineJsonSchemas()`).
const planReadingTypes = (prefix) => Object.fromEntries(Object.entries({
  "": "PlanReading", ".checks[]": "PlanCheck", ".brief": "PlanBrief",
  ".brief.gains[]": "PlanBenefit", ".brief.keeps[]": "PlanBenefit", ".brief.checks[]": "PlanCheckName",
}).map(([suffix, name]) => [prefix + suffix, { rust: name, swift: name }]));

const PATH_TYPE_NAMES = {
  "responses.sessionInfo": { rust: "SessionInfo", swift: "SessionInfo" },
  "responses.sessionInfo.processes[]": { rust: "SessionProcess", swift: "SessionProcess" },

  ...planReadingTypes("responses.stepCards.cards[].terms.reading"),
  ...planReadingTypes("responses.approvalCard.reading"),
  // LiveSession
  "responses.liveSessionWindow": { rust: "LiveSessionWindow", swift: "LiveSessionWindow" },
  "responses.liveSessionWindow.session": { rust: "SessionRef", swift: "LiveSessionRef", kind: "tagged_union", tag: "kind" },
  "responses.liveSessionWindow.window": { rust: "Window", swift: "LiveWindow", kind: "ok_union" },
  "responses.liveSessionWindow.window#ok=true": { rust: "WindowRead", swift: null },
  "responses.liveSessionWindow.window#ok=false": { rust: "WindowMissing", swift: null },
  "responses.liveSessionWindow.window#ok=true.records[]": { rust: "LiveRecord", swift: "LiveRecord", kind: "tagged_union", tag: "k" },
  "responses.liveSessionWindow.thread": { rust: "ThreadFacts", swift: "ThreadFacts" },
  "responses.liveSessionWindow.thread.agent": { rust: "ThreadAgent", swift: "ThreadAgent" },
  "responses.liveSessionWindow.thread.turn": { rust: "ThreadTurn", swift: "ThreadTurn" },
  "responses.liveSessionWindow.thread.questions[]": { rust: "ThreadQuestion", swift: "ThreadQuestion" },
  "responses.liveSessionWindow.thread.questions[].parts[]": { rust: "ThreadPart", swift: "ThreadPart" },
  "responses.liveSessionWindow.thread.terminal": { rust: "ThreadTerminal", swift: "ThreadTerminal" },
  "responses.liveSessionWindow.thread.ended": { rust: "ThreadEnded", swift: "ThreadEnded" },
  "responses.liveSessionWindow.thread.ship": { rust: "ThreadShip", swift: "ThreadShip" },
  "responses.liveThreads": { rust: "LiveThreads", swift: "LiveThreads" },
  "responses.liveThreads.threads[]": { rust: "ThreadRow", swift: "ThreadRow" },

  // Work rows
  "responses.workRows": { rust: "WorkRows", swift: "WorkRows" },
  "responses.workRows.groups[]": { rust: "Group", swift: "WorkGroup" },
  "responses.workRows.rows[]": { rust: "WorkRow", swift: "WorkRow" },
  "responses.workRows.rows[].status": { rust: "Status", swift: "WorkStatus" },
  "responses.workRows.rows[].word": { rust: "Word", swift: "WorkWord" },
  "responses.workRows.rows[].need": { rust: "NeedRow", swift: "NeedRow" },
  "responses.workRows.rows[].need.action": { rust: "Action", swift: "NeedAction" },
  "responses.workRows.rows[].need.question": { rust: "Question", swift: "NeedQuestion" },
  "responses.workRows.rows[].need.question.options[]": { rust: "QuestionOption", swift: "NeedQuestion.Option" },
  "responses.workRows.rows[].need.agentQuote": { rust: "AgentReportQuote", swift: "AgentReportQuote" },
  "responses.workRows.rows[].waiting": { rust: "Waiting", swift: "WorkWaiting" },
  "responses.workRows.rows[].waitsFor[]": { rust: "LinkedWords", swift: "LinkedWords" },
  "responses.workRows.rows[].archived": { rust: "WorkRowArchived", swift: "WorkRowArchived" },
  "responses.workRows.rows[].movedToRoadmap": { rust: "WorkRowMovedToRoadmap", swift: "WorkRowMovedToRoadmap" },
  "responses.workRows.forYou": { rust: "ForYou", swift: "ForYou" },
  "responses.workRows.forYou.labels": { rust: "ForYouLabels", swift: "ForYouLabels" },
  "responses.workRows.forYou.groups[]": { rust: "ForYouGroup", swift: "ForYouGroup" },
  "responses.workRows.forYou.groups[].action": { rust: "Action", swift: "NeedAction" },
  "responses.workRows.forYou.groups[].before": { rust: "ForYouBefore", swift: "ForYouBefore" },
  "responses.workRows.forYou.groups[].waiting": { rust: "ForYouWaiting", swift: "ForYouWaiting" },
  "responses.workRows.forYou.groups[].waiting.labels": { rust: "ForYouWaitingLabels", swift: "ForYouWaitingLabels" },
  "responses.workRows.forYou.groups[].waiting.rows[]": { rust: "ForYouRow", swift: "ForYouRow" },
  "responses.workRows.forYou.groups[].waiting.more": { rust: "Action", swift: "NeedAction" },
  "responses.workRows.needs[]": { rust: "NeedGroup", swift: "NeedGroup" },
  "responses.workRows.needs[].rows[]": { rust: "NeedRow", swift: "NeedRow" },
  "responses.workRows.needs[].rows[].action": { rust: "Action", swift: "NeedAction" },
  "responses.workRows.needs[].rows[].question": { rust: "Question", swift: "NeedQuestion" },
  "responses.workRows.needs[].rows[].question.options[]": { rust: "QuestionOption", swift: "NeedQuestion.Option" },
  "responses.workRows.needs[].rows[].agentQuote": { rust: "AgentReportQuote", swift: "AgentReportQuote" },
  "responses.workRows.spend": { rust: "Spend", swift: "SpendSummary" },
  "responses.workRows.limits[]": { rust: "ProviderLimit", swift: "ProviderLimit" },

  // Step cards
  "responses.stepCards.question": { rust: "StepDecision", swift: "StepQuestion" },
  "responses.stepCards.question.options[]": { rust: "StepDecisionOption", swift: "StepQuestion.Option" },
  "responses.stepCards.steer": { rust: "StepSteer", swift: "StepSteer" },
  "responses.stepCards.liveProgress": { rust: "StepLiveProgress", swift: "StepLiveProgress" },
  "responses.taskConversation": { rust: "TaskConversation", swift: "TaskConversation" },
  "responses.taskConversation.agent": { rust: "ConversationAgent", swift: "ConversationAgent" },
  "responses.taskConversation.live": { rust: "ConversationLive", swift: "ConversationLive" },
  "responses.taskConversation.items[]": { rust: "ConversationItem", swift: "ConversationItem", kind: "tagged_union", tag: "kind" },
  "responses.taskConversation.items[]#files.files[]": { rust: "ConversationFile", swift: "ConversationFile" },
  "responses.taskConversation.items[]#revision.notes[]": { rust: "ConversationNote", swift: "ConversationNote" },
  "responses.stepCards": { rust: "StepCards", swift: "StepCards" },
  "responses.stepCards.finish": { rust: "StepFinish", swift: "StepFinish" },
  "responses.stepCards.finish.kept": { rust: "StepKept", swift: "StepFinish.Kept" },
  "responses.stepCards.recovery": { rust: "StepRecovery", swift: "StepRecovery" },
  "responses.stepCards.recovery.choices[]": { rust: "RecoveryChoice", swift: "RecoveryChoice" },
  "responses.stepCards.task": { rust: "StepTask", swift: "StepTask" },
  "responses.stepCards.waitsFor[]": { rust: "LinkedWords", swift: "LinkedWords" },
  "responses.stepCards.models[]": { rust: "TaskStepModel", swift: "StepModel" },
  "responses.stepCards.cards[]": { rust: "StepCard", swift: "StepCard" },
  "responses.stepCards.cards[].agent": { rust: "Agent", swift: "StepAgent" },
  "responses.stepCards.cards[].terms": { rust: "StepTerms", swift: "ApprovalTerms" },
  "responses.stepCards.cards[].terms.decision": { rust: "ApprovalDecision", swift: "ApprovalTerms.Decision" },
  "responses.stepCards.cards[].terms.decision.agents": { rust: "DecisionAgents", swift: "ApprovalTerms.DecisionAgents" },
  "responses.stepCards.cards[].terms.decision.risk": { rust: "DecisionRisk", swift: "ApprovalTerms.DecisionRisk" },
  "responses.stepCards.cards[].terms.decision.waiting": { rust: "DecisionWaiting", swift: "ApprovalTerms.DecisionWaiting" },
  "responses.stepCards.cards[].terms.rows[]": { rust: "TermsRow", swift: "ApprovalTerms.Row" },
  "responses.stepCards.cards[].terms.usual[]": { rust: "UsualTerm", swift: "ApprovalTerms.Usual" },
  "responses.stepCards.review": { rust: "Review", swift: "StepReview" },
  "responses.stepCards.review.accept": { rust: "ReviewAccept", swift: "StepReview.Accept" },
  "responses.stepCards.shell": { rust: "Shell", swift: "StepShell" },
  "responses.stepCards.failure": { rust: "Failure", swift: "StepFailure" },
  "responses.stepCards.waiting": { rust: "StepWaiting", swift: "StepWaiting" },
  "responses.stepCards.held": { rust: "TaskHold", swift: "StepHeld" },
  "responses.stepCards.retry": { rust: "RetryPins", swift: "StepRetry" },
  "responses.stepCards.planStopped": { rust: "PlanStopped", swift: "StepPlanStopped" },
  "responses.stepCards.planStopped.again": { rust: "PlanAsk", swift: "PlanAsk" },
  "responses.stepCards.plan": { rust: "PlanAsk", swift: "PlanAsk" },
  "responses.stepCards.approval": { rust: "Approval", swift: "StepApproval" },
  "responses.stepCards.agentChoices": { rust: "AgentChoices", swift: "TaskAgentChoices" },
  "responses.stepCards.agentChoices.plan[]": { rust: "AgentChoice", swift: "TaskAgentChoice" },
  "responses.stepCards.agentChoices.build[]": { rust: "AgentChoice", swift: "TaskAgentChoice" },
  "responses.stepCards.pendingAgentChange": { rust: "PendingAgentChange", swift: "PendingAgentChange" },
  "responses.stepCards.landing": { rust: "StepLanding", swift: "StepLanding" },
  "responses.stepCards.runChecks": { rust: "RunChecksOffer", swift: "RunChecksOffer" },
  "responses.stepCards.behindMain": { rust: "BehindMain", swift: "BehindMain" },
  "responses.stepCards.findings[]": { rust: "StepFinding", swift: "StepFinding" },
  "responses.stepCards.stopped": { rust: "StepStopped", swift: "StepStopped" },
  "responses.stepCards.movedToRoadmap": { rust: "StepMovedToRoadmap", swift: "StepMovedToRoadmap" },

  // Approval card
  "responses.approvalCard": { rust: "ApprovalCard", swift: "ApprovalCard" },
  "responses.approvalCard.terms[]": { rust: "Term", swift: "ApprovalTerm" },

  // Result diff
  "responses.resultDiff": { rust: "ResultDiff", swift: "ResultDiff" },
  "responses.resultDiff.totals": { rust: "DiffTotals", swift: "ResultDiffTotals" },
  "responses.resultDiff.files[]": { rust: "DiffFile", swift: "ResultDiffEntry" },
  "responses.resultDiffFile": { rust: "ResultDiffFile", swift: "ResultDiffFile" },
  "responses.resultDiffFile.file": { rust: "FileHunks", swift: "ResultDiffFileBody" },
  "responses.resultDiffFile.file.hunks[]": { rust: "Hunk", swift: "DiffHunk" },
  "responses.resultDiffFile.file.hunks[].lines[]": { rust: "DiffLine", swift: "DiffLine" },
  "responses.resultDiffContext": { rust: "ResultDiffContext", swift: "ResultDiffContext" },
  "responses.resultDiffContext.lines[]": { rust: "ContextLine", swift: "ResultDiffContextLine" },

  // Task result
  "responses.taskResult": { rust: "TaskResult", swift: "TaskResultResponse" },
  "responses.taskResult.report": { rust: "TaskResultReport", swift: "TaskResultReport", kind: "ok_union" },
  "responses.taskResult.report#ok=true.items[]": { rust: "TaskResultReportItem", swift: "TaskResultReportItem" },
  "responses.taskResult.report#ok=true.followUps[]": { rust: "TaskResultReportFollowUp", swift: "TaskResultReportFollowUp" },
  "responses.taskResult.report#ok=true.shots[]": { rust: "TaskResultReportShot", swift: "TaskResultReportShot" },
  "responses.taskResult.handoff": { rust: "TaskResultHandoff", swift: "TaskResultHandoff" },
  "responses.taskResult.proof[]": { rust: "ResultCheckRow", swift: "ResultCheckRow" },
  "responses.taskResult.screenshots[]": { rust: "TaskResultScreenshot", swift: "TaskResultScreenshot" },

  // Sign-in, refusals, handshake
  "responses.linkRedemption": { rust: "LinkRedemption", swift: "LinkRedemption" },
  "responses.linkRedemption.cookie": { rust: "SessionCookie", swift: "SessionCookie" },
  "requests.linkRedemption": { rust: "LinkRedemptionRequest", swift: "LinkRedemptionRequest" },
  "responses.refusal": { rust: "Refusal", swift: "EngineRefusal" },
  "responses.whatsNew": { rust: "WhatsNew", swift: "WhatsNew" },
  "responses.whatsNew.versions[]": { rust: "UpdateVersion", swift: "UpdateVersion" },
  "responses.whatsNew.versions[].actions[]": { rust: "NoteItem", swift: "NoteItem" },
  "responses.whatsNew.versions[].additions[]": { rust: "NoteItem", swift: "NoteItem" },
  "responses.whatsNew.versions[].improvements[]": { rust: "NoteItem", swift: "NoteItem" },
  "responses.hello": { rust: "Hello", swift: "EngineHello" },

  // Agents & Models
  "responses.agents": { rust: "AgentsRead", swift: "AgentsReadResponse" },
  "responses.agents.agents[]": { rust: "AgentRow", swift: "AgentRow" },
  "responses.agents.agents[].setup": { rust: "AgentSetup", swift: "AgentSetup" },
  "responses.agents.agents[].chat": { rust: "AgentUse", swift: "AgentUse" },
  "responses.agents.agents[].build": { rust: "AgentBuildUse", swift: "AgentBuildUse" },
  "responses.agents.firstTask": { rust: "FirstTask", swift: "FirstTaskAgent" },
  "responses.models": { rust: "ModelsRead", swift: "ModelsReadResponse" },
  "responses.models.reviewSuggestion": { rust: "ReviewSuggestion", swift: "ReviewSuggestion" },
  "responses.models.roles[]": { rust: "ModelRole", swift: "ModelRoleSummary" },
  "responses.models.roles[].choices[]": { rust: "ModelChoice", swift: "ModelChoice" },
  "responses.models.roles[].choices[].models[]": { rust: "ModelOption", swift: "ModelOption" },
  "responses.models.presets[]": { rust: "AgentPreset", swift: "AgentPreset" },

  // Central Lead chat & ChatCard
  "responses.leadChat": { rust: "LeadChat", swift: "LeadChatResponse" },
  "responses.leadChat.choices[]": { rust: "LeadMessageSetup", swift: "LeadMessageSetup" },
  "responses.chatThread.items[]#message.cards[].crew": { rust: "LeadCrewChange", swift: "LeadCrewChange" },
  "responses.leadChat.messages[].cards[].crew": { rust: "LeadCrewChange", swift: "LeadCrewChange" },
  "responses.chatThread.items[]#message.cards[].sent": { rust: "LeadSent", swift: "LeadSent" },
  "responses.leadChat.messages[].cards[].sent": { rust: "LeadSent", swift: "LeadSent" },
  "responses.chatThread.items[]#message.cards[].sent.answer": { rust: "LeadSentAnswer", swift: "LeadSentAnswer" },
  "responses.leadChat.messages[].cards[].sent.answer": { rust: "LeadSentAnswer", swift: "LeadSentAnswer" },
  "responses.stepCards.leadAnswers[]": { rust: "LeadAnswered", swift: "LeadAnswered" },
  "responses.stepCards.leadAnswers[].sent": { rust: "LeadSent", swift: "LeadSent" },
  "responses.stepCards.leadAnswers[].sent.answer": { rust: "LeadSentAnswer", swift: "LeadSentAnswer" },
  "responses.leadChat.messages[].crew": { rust: "LeadMessageCrew", swift: "LeadMessageCrew" },
  "responses.leadChat.crew": { rust: "LeadCrew", swift: "LeadCrew" },
  "responses.leadChat.crew.groups[]": { rust: "LeadCrewGroup", swift: "LeadCrewGroup" },
  "responses.leadChat.crew.groups[].posts[]": { rust: "LeadCrewPost", swift: "LeadCrewPost" },
  "responses.leadChat.crew.groups[].posts[].author": { rust: "LeadCrewAuthor", swift: "LeadCrewAuthor", kind: "tagged_union", tag: "kind" },
  "responses.leadChat.crew.groups[].posts[].overlaps[]": { rust: "LeadCrewOverlap", swift: "LeadCrewOverlap" },
  "responses.leadChat.crew.running[]": { rust: "LeadCrewTask", swift: "LeadCrewTask" },
  "responses.leadChat.crew.meters[]": { rust: "LeadCrewMeter", swift: "LeadCrewMeter" },
  "responses.leadChat.queued[]": { rust: "LeadQueued", swift: "LeadQueuedMessage" },
  "responses.leadChat.earlier[]": { rust: "LeadEarlier", swift: "LeadEarlierConversation" },
  "responses.leadChat.past": { rust: "LeadPast", swift: "LeadPastConversation" },
  "responses.leadChat.messages[]": { rust: "LeadMessage", swift: "LeadMessage" },
  "responses.leadChat.messages[].work": { rust: "LeadWork", swift: "LeadWork" },
  "responses.leadChat.messages[].work.parts[]": { rust: "LeadWorkPart", swift: "LeadWorkPart", kind: "tagged_union", tag: "kind" },
  "responses.leadChat.messages[].work.parts[]#work.calls[]": { rust: "LeadWorkCall", swift: "LeadWorkCall" },
  "responses.leadChat.messages[].cards[]": { rust: "LeadCard", swift: "LeadChatCard" },
  "responses.leadChat.messages[].cards[].taskNeed": { rust: "LeadTaskNeed", swift: "LeadTaskNeed" },
  "responses.leadChat.messages[].cards[].setup": { rust: "LeadSetup", swift: "LeadSetup" },
  "responses.leadChat.messages[].cards[].setup.alternatives[]": { rust: "LeadSetupAlternative", swift: "LeadSetupAlternative" },
  "responses.leadChat.messages[].cards[].card": { rust: "ChatCard", swift: "ChatCard" },
  "responses.leadChat.messages[].cards[].card.activity": { rust: "CardActivity", swift: "CardActivity" },
  "responses.leadChat.messages[].cards[].card.activity.unblock": { rust: "CardUnblock", swift: "CardUnblock" },
  "responses.leadChat.messages[].cards[].card.activity.computers[]": { rust: "CardComputer", swift: "CardComputer" },
  "responses.leadChat.messages[].cards[].card.activity.projects[]": { rust: "CardProject", swift: "CardProject" },
  "responses.leadChat.messages[].cards[].card.blocks[]": { rust: "ChatCardBlock", swift: "ChatCardBlock", kind: "tagged_union", tag: "kind" },
  "responses.leadChat.messages[].cards[].card.blocks[]#facts.items[]": { rust: "ChatCardFact", swift: "ChatCardFact" },
  "responses.leadChat.messages[].cards[].card.blocks[]#table.columns[]": { rust: "ChatCardColumn", swift: "ChatCardColumn" },
  "responses.leadChat.messages[].cards[].card.blocks[]#chart.points[]": { rust: "ChatCardChartPoint", swift: "ChatCardChartPoint" },
  "responses.leadChat.messages[].cards[].card.buttons[]": { rust: "ChatCardButton", swift: "ChatCardButton" },
  "responses.leadChat.messages[].cards[].card.actions[]": { rust: "ChatCardAction", swift: "ChatCardAction" },
  "responses.leadChat.messages[].cards[].primary": { rust: "LeadCardPrimary", swift: "LeadCardPrimary", kind: "tagged_union", tag: "kind" },
  "responses.leadChat.messages[].cards[].links[]": { rust: "LeadLink", swift: "LeadChatLink" },
  "responses.leadChat.messages[].pageRefs[]": { rust: "LeadPageRef", swift: "LeadPageRef" },
  "responses.leadChat.messages[].ask": { rust: "LeadAsk", swift: "LeadChatAsk" },

  // Automations & Projects
  "responses.automations": { rust: "AutomationsRead", swift: "AutomationsResponse" },
  "responses.automations.automations[]": { rust: "Automation", swift: "Automation" },
  "responses.automations.automations[].triggers[]": { rust: "AutomationTrigger", swift: "AutomationTrigger" },
  "responses.projects": { rust: "ProjectsRead", swift: "ProjectsResponse" },
  "responses.projects.projects[]": { rust: "NamedPath", swift: "NamedPath" },
  "responses.projects.found[]": { rust: "NamedPath", swift: "NamedPath" },

  // Terminals
  "responses.termState": { rust: "TermState", swift: "TermStateResponse" },
  "responses.termState.projects[]": { rust: "TermProject", swift: "TermProjectSummary" },
  "responses.termState.sessions[]": { rust: "TermSession", swift: "TerminalSummary" },
  "responses.termState.sessions[].exit": { rust: "TermExit", swift: "TermExit" },
  "responses.termStarted": { rust: "TermStarted", swift: "TermStartedResponse", kind: "ok_union" },

  // Direct Chat
  "responses.directChatsList": { rust: "DirectChatsList", swift: "DirectChatsListResponse" },
  "responses.directChatsList.models[]": { rust: "DirectChatModelOption", swift: "DirectChatModelOption" },
  "responses.directChatsList.threads[]": { rust: "DirectChatSummary", swift: "DirectChatSummary" },
  "responses.directChatsList.threads[].posture": { rust: "DirectChatPosture", swift: "DirectChatPosture" },
  "responses.directChatsList.threads[].usage": { rust: "DirectChatUsage", swift: "DirectChatUsage" },
  "responses.directChatsList.threads[].sessionView": { rust: "SessionView", swift: "SessionView" },
  "responses.directChatsList.threads[].sessionView.pendingPrompt": { rust: "SessionViewPendingPrompt", swift: "SessionViewPendingPrompt" },
  "responses.directChatSteps": { rust: "DirectChatSteps", swift: "DirectChatStepsResponse" },
  "responses.directChatSteps.steps[]": { rust: "TurboStep", swift: "TurboStep" },
  "responses.directChatDetail.guardrails": { rust: "DirectChatGuardrails", swift: "DirectChatGuardrails" },
  "responses.directChatDetail.guardrails.scopes[]": { rust: "TurboScope", swift: "TurboScope" },
  "responses.directChatDetail.guardrails.pending[]": { rust: "TurboRequest", swift: "TurboRequest" },
  "responses.directChatDetail": { rust: "DirectChatDetail", swift: "DirectChatDetailResponse" },
  "responses.directChatDetail.thread": { rust: "DirectChatSummary", swift: "DirectChatSummary" },
  "responses.directChatDetail.thread.posture": { rust: "DirectChatPosture", swift: "DirectChatPosture" },
  "responses.directChatDetail.thread.usage": { rust: "DirectChatUsage", swift: "DirectChatUsage" },
  "responses.directChatDetail.thread.sessionView": { rust: "SessionView", swift: "SessionView" },
  "responses.directChatDetail.thread.sessionView.pendingPrompt": { rust: "SessionViewPendingPrompt", swift: "SessionViewPendingPrompt" },
  "responses.directChatDetail.turns[]": { rust: "DirectChatTurn", swift: "DirectChatTurn" },
  "responses.directChatDetail.turns[].secretCard": { rust: "DirectChatSecretCard", swift: "DirectChatSecretCard" },
  "responses.directChatDetail.turns[].usage": { rust: "DirectChatUsage", swift: "DirectChatUsage" },
  "responses.directChatDetail.turns[].tools[]": { rust: "DirectChatTool", swift: "DirectChatTool" },
  "responses.directChatDetail.turns[].artifacts[]": { rust: "DirectChatArtifact", swift: "DirectChatArtifact" },
  "responses.directChatDetail.turns[].timeline[]": { rust: "DirectChatTimelineItem", swift: "DirectChatTimelineItem", kind: "tagged_union", tag: "kind" },
  "responses.directChatDetail.attachments[]": { rust: "DirectChatArtifact", swift: "DirectChatArtifact" },
  "responses.directChatDetail.ships[]": { rust: "DirectChatShipSummary", swift: "DirectChatShipSummary" },
  "responses.directChatDetail.diff": { rust: "DirectChatDiff", swift: "DirectChatDiff" },
  "responses.directChatDetail.sessionView": { rust: "SessionView", swift: "SessionView" },
  "responses.directChatDetail.sessionView.pendingPrompt": { rust: "SessionViewPendingPrompt", swift: "SessionViewPendingPrompt" },
  "responses.directChatDetail.queuedFollowUp": { rust: "DirectChatQueuedFollowUp", swift: "DirectChatQueuedFollowUp" },
  "responses.termState.sessionView": { rust: "SessionView", swift: "SessionView" },
  "responses.termState.sessionView.pendingPrompt": { rust: "SessionViewPendingPrompt", swift: "SessionViewPendingPrompt" },
  "responses.termStarted#ok=true.sessionView": { rust: "SessionView", swift: "SessionView" },
  "responses.termStarted#ok=true.sessionView.pendingPrompt": { rust: "SessionViewPendingPrompt", swift: "SessionViewPendingPrompt" },
  "responses.directChatStarted": { rust: "DirectChatStarted", swift: "DirectChatStartedResponse", kind: "ok_union" },
  "responses.directChatStarted#ok=true.queuedFollowUp": { rust: "DirectChatQueuedFollowUp", swift: "DirectChatQueuedFollowUp" },
  "responses.directChatDetail.queue": { rust: "DirectChatQueue", swift: "DirectChatQueue" },
  "responses.directChatDetail.queue.items[]": { rust: "DirectChatQueueItem", swift: "DirectChatQueueItem" },
  "responses.directChatDetail.queue.held": { rust: "DirectChatQueueHeld", swift: "DirectChatQueueHeld" },
  "responses.directChatDetail.queue.switch": { rust: "DirectChatQueueSwitch", swift: "DirectChatQueueSwitch" },
  "responses.directChatDetail.providerCapabilities": { rust: "DirectChatProviderCapabilities", swift: "DirectChatProviderCapabilities" },
  "responses.directChatDetail.providerCapabilities.commands[]": { rust: "ProviderCommandCapability", swift: "ProviderCommandCapability" },
  "responses.directChatDetail.providerCapabilities.skills[]": { rust: "ProviderCommandCapability", swift: "ProviderCommandCapability" },
  "responses.directChatDetail.providerCapabilities.models[]": { rust: "ProviderModelCapability", swift: "ProviderModelCapability" },
  "responses.directChatDetail.slashCommands[]": { rust: "DirectChatSlashCommand", swift: "DirectChatSlashCommand" },
  "responses.directChatStarted#ok=true.slashCommand": { rust: "DirectChatSlashReceipt", swift: "DirectChatSlashReceipt" },
  "responses.directChatStarted#ok=false.pastedSecret": { rust: "DirectChatPastedSecret", swift: "DirectChatPastedSecret" },
  "responses.directChatSecretChoices": { rust: "DirectChatSecretChoices", swift: "DirectChatSecretChoicesResponse", kind: "ok_union" },
  "responses.directChatSecretChoices#ok=true.choices[]": { rust: "DirectChatSecretChoice", swift: "DirectChatSecretChoice" },
  "responses.directChatQueueChanged": { rust: "DirectChatQueueChanged", swift: "DirectChatQueueChangedResponse", kind: "ok_union" },
  "responses.directChatQueueChanged#ok=true.queue": { rust: "DirectChatQueue", swift: "DirectChatQueue" },
  "responses.directChatQueueChanged#ok=true.queue.items[]": { rust: "DirectChatQueueItem", swift: "DirectChatQueueItem" },
  "responses.directChatQueueChanged#ok=true.queue.held": { rust: "DirectChatQueueHeld", swift: "DirectChatQueueHeld" },
  "responses.directChatQueueChanged#ok=true.queue.switch": { rust: "DirectChatQueueSwitch", swift: "DirectChatQueueSwitch" },
  "responses.directChatQueueChanged#ok=false.queue": { rust: "DirectChatQueue", swift: "DirectChatQueue" },
  "responses.directChatQueueChanged#ok=false.queue.items[]": { rust: "DirectChatQueueItem", swift: "DirectChatQueueItem" },
  "responses.directChatQueueChanged#ok=false.queue.held": { rust: "DirectChatQueueHeld", swift: "DirectChatQueueHeld" },
  "responses.directChatQueueChanged#ok=false.queue.switch": { rust: "DirectChatQueueSwitch", swift: "DirectChatQueueSwitch" },
  "responses.directChatQueueChanged#ok=false.pastedSecret": { rust: "DirectChatPastedSecret", swift: "DirectChatPastedSecret" },
  "responses.directChatMutated": { rust: "DirectChatMutated", swift: "DirectChatMutatedResponse", kind: "ok_union" },
  "responses.directChatShipPreview": { rust: "DirectChatShipPreview", swift: "DirectChatShipPreview" },
  "responses.directChatShipped": { rust: "DirectChatShipped", swift: "DirectChatShippedResponse", kind: "ok_union" },
  "responses.directChatShipped#ok=true.ship": { rust: "DirectChatShipSummary", swift: "DirectChatShipSummary" },
  "responses.directChatAttached": { rust: "DirectChatAttached", swift: "DirectChatAttachedResponse", kind: "ok_union" },
  "responses.directChatAttached#ok=true.artifact": { rust: "DirectChatArtifact", swift: "DirectChatArtifact" },

  // Roadmap
  "responses.roadmapRanked": { rust: "RoadmapRanked", swift: "RoadmapRankedResponse" },
  "responses.roadmapRanked.board": { rust: "RoadmapBoardSummary", swift: "RoadmapBoardSummary" },
  "responses.roadmapRanked.items[]": { rust: "RoadmapRankedItem", swift: "RoadmapRankedItem" },
  "responses.roadmapRanked.items[].labels[]": { rust: "RoadmapLabel", swift: "RoadmapLabel" },
  "responses.roadmapRanked.items[].linkedTasks[]": { rust: "RoadmapLinkedTask", swift: "RoadmapLinkedTask" },
  "responses.roadmapRanked.items[].linkedTasks[].pr": { rust: "RoadmapTaskPrStatus", swift: "RoadmapTaskPrStatus" },
  "responses.roadmapRanked.items[].queue": { rust: "RoadmapQueueMeta", swift: "RoadmapQueueMeta" },
  "responses.roadmapRanked.items[].actor": { rust: "RoadmapActor", swift: "RoadmapActor" },

  "responses.roadmapReorderProposal": { rust: "RoadmapReorderProposal", swift: "RoadmapReorderProposalResponse" },
  "responses.roadmapReorderProposal.diff": { rust: "RoadmapQueueDiff", swift: "RoadmapQueueDiff" },
  "responses.roadmapReorderProposal.diff.before": { rust: "RoadmapQueueSnapshot", swift: "RoadmapQueueSnapshot" },
  "responses.roadmapReorderProposal.diff.after": { rust: "RoadmapQueueSnapshot", swift: "RoadmapQueueSnapshot" },
  "responses.roadmapReorderProposal.card": { rust: "DecideCard", swift: "DecideCard" },
  "responses.roadmapReorderProposal.card.mainChoice": { rust: "DecideChoice", swift: "DecideChoice" },
  "responses.roadmapReorderProposal.card.otherChoices[]": { rust: "DecideChoice", swift: "DecideChoice" },
  "responses.roadmapReorderProposal.card.upChoice": { rust: "DecideChoice", swift: "DecideChoice" },
  "responses.roadmapReorderProposal.card.agentQuote": { rust: "DecideAgentQuote", swift: "DecideAgentQuote" },

  "responses.roadmapBatch": { rust: "RoadmapBatch", swift: "RoadmapBatchResponse" },
  "responses.roadmapBatch.card": { rust: "DecideCard", swift: "DecideCard" },
  "responses.roadmapBatch.card.mainChoice": { rust: "DecideChoice", swift: "DecideChoice" },
  "responses.roadmapBatch.card.otherChoices[]": { rust: "DecideChoice", swift: "DecideChoice" },
  "responses.roadmapBatch.card.upChoice": { rust: "DecideChoice", swift: "DecideChoice" },
  "responses.roadmapBatch.card.agentQuote": { rust: "DecideAgentQuote", swift: "DecideAgentQuote" },

  "responses.roadmapBoard": { rust: "RoadmapBoard", swift: "RoadmapBoardResponse" },
  "responses.roadmapBoard.board": { rust: "RoadmapBoardSummary", swift: "RoadmapBoardSummary" },
  "responses.roadmapBoard.columns[]": { rust: "RoadmapColumnView", swift: "RoadmapColumnView" },
  "responses.roadmapBoard.columns[].items[]": { rust: "RoadmapCard", swift: "RoadmapCard" },
  "responses.roadmapBoard.columns[].items[].labels[]": { rust: "RoadmapLabel", swift: "RoadmapLabel" },
  "responses.roadmapBoard.columns[].items[].linkedTasks[]": { rust: "RoadmapLinkedTask", swift: "RoadmapLinkedTask" },
  "responses.roadmapBoard.columns[].items[].linkedTasks[].pr": { rust: "RoadmapTaskPrStatus", swift: "RoadmapTaskPrStatus" },
  "responses.roadmapBoard.columns[].items[].queue": { rust: "RoadmapQueueMeta", swift: "RoadmapQueueMeta" },
  "responses.roadmapBoard.columns[].items[].actor": { rust: "RoadmapActor", swift: "RoadmapActor" },
  "responses.roadmapBoard.groups[]": { rust: "RoadmapGroupView", swift: "RoadmapGroupView" },
  "responses.roadmapBoard.groups[].items[]": { rust: "RoadmapCard", swift: "RoadmapCard" },
  "responses.roadmapBoard.groups[].items[].labels[]": { rust: "RoadmapLabel", swift: "RoadmapLabel" },
  "responses.roadmapBoard.groups[].items[].linkedTasks[]": { rust: "RoadmapLinkedTask", swift: "RoadmapLinkedTask" },
  "responses.roadmapBoard.groups[].items[].linkedTasks[].pr": { rust: "RoadmapTaskPrStatus", swift: "RoadmapTaskPrStatus" },
  "responses.roadmapBoard.groups[].items[].queue": { rust: "RoadmapQueueMeta", swift: "RoadmapQueueMeta" },
  "responses.roadmapBoard.groups[].items[].actor": { rust: "RoadmapActor", swift: "RoadmapActor" },
  "responses.roadmapBoard.projects[]": { rust: "RoadmapProjectOption", swift: "RoadmapProjectOption" },

  "responses.roadmapColumnPage": { rust: "RoadmapColumnPage", swift: "RoadmapColumnPageResponse" },
  "responses.roadmapColumnPage.items[]": { rust: "RoadmapCard", swift: "RoadmapCard" },
  "responses.roadmapColumnPage.items[].labels[]": { rust: "RoadmapLabel", swift: "RoadmapLabel" },
  "responses.roadmapColumnPage.items[].linkedTasks[]": { rust: "RoadmapLinkedTask", swift: "RoadmapLinkedTask" },
  "responses.roadmapColumnPage.items[].linkedTasks[].pr": { rust: "RoadmapTaskPrStatus", swift: "RoadmapTaskPrStatus" },
  "responses.roadmapColumnPage.items[].queue": { rust: "RoadmapQueueMeta", swift: "RoadmapQueueMeta" },
  "responses.roadmapColumnPage.items[].actor": { rust: "RoadmapActor", swift: "RoadmapActor" },

  "responses.roadmapItemDetail": { rust: "RoadmapItemDetail", swift: "RoadmapItemDetailResponse" },
  "responses.roadmapItemDetail.item": { rust: "RoadmapItemDetailObject", swift: "RoadmapItem" },
  "responses.roadmapItemDetail.item.labels[]": { rust: "RoadmapLabel", swift: "RoadmapLabel" },
  "responses.roadmapItemDetail.item.linkedTasks[]": { rust: "RoadmapLinkedTask", swift: "RoadmapLinkedTask" },
  "responses.roadmapItemDetail.item.linkedTasks[].pr": { rust: "RoadmapTaskPrStatus", swift: "RoadmapTaskPrStatus" },
  "responses.roadmapItemDetail.item.queue": { rust: "RoadmapQueueMeta", swift: "RoadmapQueueMeta" },
  "responses.roadmapItemDetail.item.actor": { rust: "RoadmapActor", swift: "RoadmapActor" },
  "responses.roadmapItemDetail.item.bodyBlocks[]": { rust: "RoadmapMarkdownBlock", swift: "RoadmapMarkdownBlock", kind: "tagged_union", tag: "kind" },
  "responses.roadmapItemDetail.item.bodyBlocks[]#paragraph.lines[][]": { rust: "RoadmapMarkdownInline", swift: "RoadmapMarkdownInline", kind: "tagged_union", tag: "kind" },
  "responses.roadmapItemDetail.item.bodyBlocks[]#list.items[]": { rust: "RoadmapMarkdownListItem", swift: "RoadmapMarkdownListItem" },
  "responses.roadmapItemDetail.item.bodyBlocks[]#list.items[].pieces[]": { rust: "RoadmapMarkdownInline", swift: "RoadmapMarkdownInline", kind: "tagged_union", tag: "kind" },
  "responses.roadmapItemDetail.item.links[]": { rust: "RoadmapLink", swift: "RoadmapLink" },
  "responses.roadmapItemDetail.item.allLabels[]": { rust: "RoadmapLabel", swift: "RoadmapLabel" },
  "responses.roadmapItemDetail.item.allLinkedTasks[]": { rust: "RoadmapLinkedTask", swift: "RoadmapLinkedTask" },
  "responses.roadmapItemDetail.item.allLinkedTasks[].pr": { rust: "RoadmapTaskPrStatus", swift: "RoadmapTaskPrStatus" },
  "responses.roadmapItemDetail.columns[]": { rust: "RoadmapColumnSummary", swift: "RoadmapColumnSummary" },
  "responses.roadmapItemDetail.subItems[]": { rust: "RoadmapCard", swift: "RoadmapCard" },
  "responses.roadmapItemDetail.subItems[].labels[]": { rust: "RoadmapLabel", swift: "RoadmapLabel" },
  "responses.roadmapItemDetail.subItems[].linkedTasks[]": { rust: "RoadmapLinkedTask", swift: "RoadmapLinkedTask" },
  "responses.roadmapItemDetail.subItems[].linkedTasks[].pr": { rust: "RoadmapTaskPrStatus", swift: "RoadmapTaskPrStatus" },
  "responses.roadmapItemDetail.subItems[].queue": { rust: "RoadmapQueueMeta", swift: "RoadmapQueueMeta" },
  "responses.roadmapItemDetail.subItems[].actor": { rust: "RoadmapActor", swift: "RoadmapActor" },
  "responses.roadmapItemDetail.deps[]": { rust: "RoadmapDep", swift: "RoadmapDep" },
  "responses.roadmapItemDetail.comments[]": { rust: "RoadmapComment", swift: "RoadmapComment" },
  "responses.roadmapItemDetail.comments[].blocks[]": { rust: "RoadmapMarkdownBlock", swift: "RoadmapMarkdownBlock", kind: "tagged_union", tag: "kind" },
  "responses.roadmapItemDetail.comments[].blocks[]#paragraph.lines[][]": { rust: "RoadmapMarkdownInline", swift: "RoadmapMarkdownInline", kind: "tagged_union", tag: "kind" },
  "responses.roadmapItemDetail.comments[].blocks[]#list.items[]": { rust: "RoadmapMarkdownListItem", swift: "RoadmapMarkdownListItem" },
  "responses.roadmapItemDetail.comments[].blocks[]#list.items[].pieces[]": { rust: "RoadmapMarkdownInline", swift: "RoadmapMarkdownInline", kind: "tagged_union", tag: "kind" },
  "responses.roadmapItemDetail.comments[].actor": { rust: "RoadmapActor", swift: "RoadmapActor" },
  "responses.roadmapItemDetail.activity[]": { rust: "RoadmapEvent", swift: "RoadmapEvent" },
  "responses.roadmapItemDetail.activity[].actor": { rust: "RoadmapActor", swift: "RoadmapActor" },
  "responses.roadmapItemDetail.projects[]": { rust: "RoadmapProjectOption", swift: "RoadmapProjectOption" },

  "responses.roadmapEvents": { rust: "RoadmapEvents", swift: "RoadmapEventsResponse" },
  "responses.roadmapEvents.events[]": { rust: "RoadmapEvent", swift: "RoadmapEvent" },
  "responses.roadmapEvents.events[].actor": { rust: "RoadmapActor", swift: "RoadmapActor" },

  "responses.roadmapSchema": { rust: "RoadmapSchemaRead", swift: "RoadmapSchemaResponse" },
  "responses.roadmapSchema.board": { rust: "RoadmapBoardSummary", swift: "RoadmapBoardSummary" },
  "responses.roadmapSchema.columns[]": { rust: "RoadmapColumnSummary", swift: "RoadmapColumnSummary" },
  "responses.roadmapSchema.allowedRepos[]": { rust: "RoadmapProjectOption", swift: "RoadmapProjectOption" },
  "responses.roadmapSchema.schemas[]": { rust: "RoadmapSchemaDef", swift: "RoadmapSchemaDef" },
  "responses.roadmapSchema.schemas[].fields[]": { rust: "RoadmapSchemaField", swift: "RoadmapSchemaField" },
  "responses.roadmapSchema.limits": { rust: "RoadmapLimits", swift: "RoadmapLimits" },

  "responses.roadmapMutated": { rust: "RoadmapMutated", swift: "RoadmapMutatedResponse" },

  "responses.roadmapPromotePreview": { rust: "RoadmapPromotePreview", swift: "RoadmapPromotePreviewResponse" },
  "responses.roadmapPromotePreview.acceptance[]": { rust: "RoadmapPromoteAcceptance", swift: "RoadmapPromoteAcceptance" },
  "responses.roadmapPromotePreview.projects[]": { rust: "RoadmapProjectOption", swift: "RoadmapProjectOption" },

  "responses.roadmapPromoted": { rust: "RoadmapPromoted", swift: "RoadmapPromotedResponse" },

  "responses.roadmapViews": { rust: "RoadmapViews", swift: "RoadmapViewsResponse" },
  "responses.roadmapViews.views[]": { rust: "RoadmapSavedView", swift: "RoadmapSavedView" },
  "responses.roadmapViews.views[].spec": { rust: "RoadmapSavedViewSpec", swift: "RoadmapSavedViewSpec" },
  "responses.roadmapViews.views[].spec.display": { rust: "RoadmapDisplayOptions", swift: "RoadmapDisplayOptions" },
  "responses.roadmapViews.views[].spec.filter": { rust: "RoadmapFilterSpec", swift: "RoadmapFilterSpec" },
  "responses.roadmapViews.defaultDisplay": { rust: "RoadmapDisplayOptions", swift: "RoadmapDisplayOptions" },
  "responses.roadmapViews.boards[]": { rust: "RoadmapBoardOption", swift: "RoadmapBoardOption" },
  "responses.roadmapViews.schemas[]": { rust: "RoadmapSchemaDef", swift: "RoadmapSchemaDef" },
  "responses.roadmapViews.schemas[].fields[]": { rust: "RoadmapSchemaField", swift: "RoadmapSchemaField" },
  "responses.roadmapViews.ingestNotice": { rust: "RoadmapIngestNotice", swift: "RoadmapIngestNotice" },

  "responses.roadmapFilterPreview": { rust: "RoadmapFilterPreview", swift: "RoadmapFilterPreviewResponse" },
  "responses.roadmapFilterPreview.filter": { rust: "RoadmapFilterSpec", swift: "RoadmapFilterSpec" },

  "responses.roadmapImport": { rust: "RoadmapImportPreview", swift: "RoadmapImportPreviewResponse" },
  "responses.roadmapImport.items[]": { rust: "RoadmapImportPreviewItem", swift: "RoadmapImportPreviewItem" },
  "responses.roadmapImport.items[].labels[]": { rust: "RoadmapLabel", swift: "RoadmapLabel" },

  "responses.roadmapSplit": { rust: "RoadmapSplitBoard", swift: "RoadmapSplitBoardResponse" },

  // Swipe to decide deck
  "responses.decideDeck": { rust: "DecideDeck", swift: "DecideDeckResponse" },
  "responses.decideDeck.cards[]": { rust: "DecideCard", swift: "DecideCard" },
  "responses.decideDeck.cards[].mainChoice": { rust: "DecideChoice", swift: "DecideChoice" },
  "responses.decideDeck.cards[].otherChoices[]": { rust: "DecideChoice", swift: "DecideChoice" },
  "responses.decideDeck.cards[].upChoice": { rust: "DecideChoice", swift: "DecideChoice" },
  "responses.decideDeck.cards[].agentQuote": { rust: "AgentReportQuote", swift: "AgentReportQuote" },
  "responses.chatTray": { rust: "ChatTray", swift: "ChatTrayResponse" },
  "responses.chatTray.items[]": { rust: "TrayItem", swift: "TrayItem" },
  "responses.chatTray.items[].card": { rust: "DecideCard", swift: "DecideCard" },
  "responses.chatTray.items[].card.mainChoice": { rust: "DecideChoice", swift: "DecideChoice" },
  "responses.chatTray.items[].card.otherChoices[]": { rust: "DecideChoice", swift: "DecideChoice" },
  "responses.chatTray.items[].card.upChoice": { rust: "DecideChoice", swift: "DecideChoice" },
  "responses.chatTray.items[].card.agentQuote": { rust: "AgentReportQuote", swift: "AgentReportQuote" },
  "responses.chatTray.items[].draft": { rust: "TrayDraft", swift: "TrayDraft" },
  "responses.chatTray.items[].draft.payload": { rust: "TrayAnswer", swift: "TrayAnswer" },
  "responses.chatTray.counts": { rust: "TrayCounts", swift: "TrayCounts" },
  "responses.chatThread": { rust: "ChatThread", swift: "ChatThreadResponse" },
  "responses.chatThread.readMark": { rust: "ThreadReadMark", swift: "ThreadReadMark" },
  "responses.chatThread.items[]": { rust: "ThreadItem", swift: "ThreadItem", kind: "tagged_union", tag: "kind" },
  "responses.chatThread.items[]#message.sender": { rust: "ThreadSender", swift: "ThreadSender", kind: "tagged_union", tag: "kind" },
  "responses.chatThread.items[]#message.pageRefs[]": { rust: "LeadPageRef", swift: "LeadPageRef" },
  "responses.chatThread.items[]#message.blocks[]": { rust: "ThreadBlock", swift: "ThreadBlock", kind: "tagged_union", tag: "kind" },
  "responses.chatThread.items[]#message.blocks[]#paragraph.lines[][]": { rust: "RoadmapMarkdownInline", swift: "RoadmapMarkdownInline", kind: "tagged_union", tag: "kind" },
  "responses.chatThread.items[]#message.blocks[]#list.items[]": { rust: "RoadmapMarkdownListItem", swift: "RoadmapMarkdownListItem" },
  "responses.chatThread.items[]#message.blocks[]#list.items[].pieces[]": { rust: "RoadmapMarkdownInline", swift: "RoadmapMarkdownInline", kind: "tagged_union", tag: "kind" },
  "responses.chatThread.items[]#message.cards[]": { rust: "LeadCard", swift: "LeadChatCard" },
  "responses.chatThread.items[]#message.cards[].taskNeed": { rust: "LeadTaskNeed", swift: "LeadTaskNeed" },
  "responses.chatThread.items[]#message.cards[].setup": { rust: "LeadSetup", swift: "LeadSetup" },
  "responses.chatThread.items[]#message.cards[].setup.alternatives[]": { rust: "LeadSetupAlternative", swift: "LeadSetupAlternative" },
  "responses.chatThread.items[]#message.cards[].card": { rust: "ChatCard", swift: "ChatCard" },
  "responses.chatThread.items[]#message.cards[].card.activity": { rust: "CardActivity", swift: "CardActivity" },
  "responses.chatThread.items[]#message.cards[].card.activity.unblock": { rust: "CardUnblock", swift: "CardUnblock" },
  "responses.chatThread.items[]#message.cards[].card.activity.computers[]": { rust: "CardComputer", swift: "CardComputer" },
  "responses.chatThread.items[]#message.cards[].card.activity.projects[]": { rust: "CardProject", swift: "CardProject" },
  "responses.chatThread.items[]#message.cards[].card.blocks[]": { rust: "ChatCardBlock", swift: "ChatCardBlock", kind: "tagged_union", tag: "kind" },
  "responses.chatThread.items[]#message.cards[].card.blocks[]#facts.items[]": { rust: "ChatCardFact", swift: "ChatCardFact" },
  "responses.chatThread.items[]#message.cards[].card.blocks[]#table.columns[]": { rust: "ChatCardColumn", swift: "ChatCardColumn" },
  "responses.chatThread.items[]#message.cards[].card.blocks[]#chart.points[]": { rust: "ChatCardChartPoint", swift: "ChatCardChartPoint" },
  "responses.chatThread.items[]#message.cards[].card.buttons[]": { rust: "ChatCardButton", swift: "ChatCardButton" },
  "responses.chatThread.items[]#message.cards[].card.actions[]": { rust: "ChatCardAction", swift: "ChatCardAction" },
  "responses.chatThread.items[]#message.cards[].primary": { rust: "LeadCardPrimary", swift: "LeadCardPrimary", kind: "tagged_union", tag: "kind" },
  "responses.chatThread.items[]#message.cards[].links[]": { rust: "LeadLink", swift: "LeadChatLink" },
  "responses.chatThread.items[]#message.attachments[]": { rust: "ThreadAttachment", swift: "ThreadAttachment" },
  "responses.chatThread.items[]#aside.sender": { rust: "ThreadSender", swift: "ThreadSender", kind: "tagged_union", tag: "kind" },
  "responses.chatThread.items[]#pin.sender": { rust: "ThreadSender", swift: "ThreadSender", kind: "tagged_union", tag: "kind" },

  "requests.roadmapCreateItem": { rust: "RoadmapCreateItemRequest", swift: "RoadmapCreateItemRequest" },
  "requests.roadmapCreateItem.links[]": { rust: "RoadmapLink", swift: "RoadmapLink" },
  "requests.roadmapUpdateItem": { rust: "RoadmapUpdateItemRequest", swift: "RoadmapUpdateItemRequest" },
  "requests.roadmapUpdateItem.links[]": { rust: "RoadmapLink", swift: "RoadmapLink" },
  "requests.roadmapMoveItem": { rust: "RoadmapMoveItemRequest", swift: "RoadmapMoveItemRequest" },
  "requests.roadmapLabels": { rust: "RoadmapLabelsRequest", swift: "RoadmapLabelsRequest" },
  "requests.roadmapDeps": { rust: "RoadmapDepsRequest", swift: "RoadmapDepsRequest" },
  "requests.roadmapComment": { rust: "RoadmapCommentRequest", swift: "RoadmapCommentRequest" },
  "requests.roadmapLink": { rust: "RoadmapLinkRequest", swift: "RoadmapLinkRequest" },
  "requests.roadmapBulk": { rust: "RoadmapBulkRequest", swift: "RoadmapBulkRequest" },
  "requests.roadmapPromotePreview": { rust: "RoadmapPromotePreviewRequest", swift: "RoadmapPromotePreviewRequest" },
  "requests.roadmapPromotePreview.acceptance[]": { rust: "RoadmapPromoteAcceptance", swift: "RoadmapPromoteAcceptance" },
  "requests.roadmapPromote": { rust: "RoadmapPromoteRequest", swift: "RoadmapPromoteRequest" },
  "requests.roadmapPromote.acceptance[]": { rust: "RoadmapPromoteAcceptance", swift: "RoadmapPromoteAcceptance" },
  "requests.roadmapViewSave": { rust: "RoadmapViewSaveRequest", swift: "RoadmapViewSaveRequest" },
  "requests.roadmapViewSave.spec": { rust: "RoadmapSavedViewSpec", swift: "RoadmapSavedViewSpec" },
  "requests.roadmapViewSave.spec.display": { rust: "RoadmapDisplayOptions", swift: "RoadmapDisplayOptions" },
  "requests.roadmapViewSave.spec.filter": { rust: "RoadmapFilterSpec", swift: "RoadmapFilterSpec" },
  "requests.roadmapConfig": { rust: "RoadmapConfigRequest", swift: "RoadmapConfigRequest" },
  "requests.roadmapConfig.columns[]": { rust: "RoadmapConfigColumn", swift: "RoadmapConfigColumn" },
  "requests.roadmapConfig.schemas[]": { rust: "RoadmapSchemaDef", swift: "RoadmapSchemaDef" },
  "requests.roadmapConfig.schemas[].fields[]": { rust: "RoadmapSchemaField", swift: "RoadmapSchemaField" },
  "requests.roadmapConfig.defaultDisplay": { rust: "RoadmapDisplayOptions", swift: "RoadmapDisplayOptions" },
  "requests.roadmapFilterPreview": { rust: "RoadmapFilterPreviewRequest", swift: "RoadmapFilterPreviewRequest" },
  "requests.roadmapImport": { rust: "RoadmapImportRequest", swift: "RoadmapImportRequest" },
  "requests.roadmapSplit": { rust: "RoadmapSplitRequest", swift: "RoadmapSplitRequest" },
  "requests.roadmapReorderProposal": { rust: "RoadmapReorderProposalRequest", swift: "RoadmapReorderProposalRequest" },
  "requests.roadmapBatch": { rust: "RoadmapBatchRequest", swift: "RoadmapBatchRequest" },
};

PATH_TYPE_NAMES["responses.leadChat.messages[].setup"] = { rust: "SentSetup", swift: "SentSetup" };
PATH_TYPE_NAMES["responses.stepCards.setup"] = { rust: "ChosenSetup", swift: "ChosenSetup" };
for (const parent of ["leadChat.messages[].cards[]", "chatThread.items[]#message.cards[]"]) {
  const path = `responses.${parent}.workflowDraft`;
  PATH_TYPE_NAMES[path] = { rust: "LeadWorkflowDraft", swift: "LeadWorkflowDraft" };
  PATH_TYPE_NAMES[`${path}.requested`] = { rust: "LeadWorkflowSetup", swift: "LeadWorkflowSetup" };
  PATH_TYPE_NAMES[`${path}.alternatives[]`] = { rust: "LeadWorkflowAlternative", swift: "LeadWorkflowAlternative" };
  PATH_TYPE_NAMES[`${path}.change`] = { rust: "LeadWorkflowChange", swift: "LeadWorkflowChange" };
  PATH_TYPE_NAMES[`${path}.costRange`] = { rust: "LeadWorkflowCostRange", swift: "LeadWorkflowCostRange" };
  PATH_TYPE_NAMES[`${path}.steps[]`] = { rust: "LeadWorkflowStep", swift: "LeadWorkflowStep" };
}

for (const parent of ["resultDiff", "taskResult", "decideDeck.cards[]", "roadmapReorderProposal.card", "roadmapBatch.card", "chatTray.items[].card"]) {
  const path = `responses.${parent}.evidence`;
  PATH_TYPE_NAMES[path] = { rust: "ResultEvidenceSummary", swift: "ResultEvidenceSummary" };
  PATH_TYPE_NAMES[`${path}.checks`] = { rust: "EvidenceChecks", swift: "EvidenceChecks" };
  PATH_TYPE_NAMES[`${path}.checks.rows[]`] = { rust: "EvidenceCheckRow", swift: "EvidenceCheckRow" };
  PATH_TYPE_NAMES[`${path}.screenshots[]`] = { rust: "EvidenceScreenshot", swift: "EvidenceScreenshot" };
  PATH_TYPE_NAMES[`${path}.files[]`] = PATH_TYPE_NAMES["responses.resultDiff.files[]"];
  PATH_TYPE_NAMES[`${path}.hunks[]`] = { rust: "EvidenceHunk", swift: "EvidenceHunk" };
}
for (const card of ["decideDeck.cards[]", "roadmapReorderProposal.card", "roadmapBatch.card", "chatTray.items[].card"]) {
  PATH_TYPE_NAMES[`responses.${card}.request`] = { rust: "TurboRequest", swift: "TurboRequest" };
}

// Enum paths -> Rust closed enums (where Rust models use typed enums) and Swift OpenWireEnums. A Swift `open: true` enum
// is an open set of ids (agent ids): a struct whose unknown values keep their raw string and encode back unchanged.
const ENUM_SPECS = {
  "responses.liveSessionWindow.thread.runtime": {
    rust: { name: "ThreadRuntime", renameAll: "kebab-case", copyEq: false },
    swift: { name: "ThreadRuntime" },
  },
  "responses.liveSessionWindow.thread.terminal.lifecycle": {
    rust: { name: "TerminalLifecycle", renameAll: "lowercase", copyEq: false },
    swift: { name: "TerminalLifecycle" },
  },
  "responses.liveSessionWindow.thread.terminal.viewing": {
    rust: { name: "TerminalViewing", renameAll: "lowercase", copyEq: false },
    swift: { name: "TerminalViewing" },
  },
  "responses.liveSessionWindow.thread.terminal.control": {
    rust: { name: "TerminalControl", renameAll: "lowercase", copyEq: false, variants: { self: "ThisClient" } },
    swift: { name: "TerminalControl", cases: { self: "thisClient" } },
  },
  "responses.hello.mode": {
    rust: { name: "InstallMode", renameAll: "lowercase", copyEq: true },
    swift: { name: "InstallMode" },
  },
  "responses.hello.defaultChain": {
    rust: { name: "DefaultChain", renameAll: "kebab-case", copyEq: true },
    swift: { name: "DefaultChain" },
  },
  "responses.liveSessionWindow.thread.level": { swift: { name: "FlexibleLevel" } },
  "responses.liveThreads.threads[].level": { swift: { name: "FlexibleLevel" } },
  "responses.liveSessionWindow.thread.questions[].kind": { swift: { name: "ThreadQuestionKind" } },
  "responses.liveSessionWindow.thread.questions[].state": { swift: { name: "AnswerState" } },
  "responses.workRows.rows[].status.tone": { swift: { name: "WorkStatusTone" } },
  "responses.workRows.rows[].word.tone": { swift: { name: "WorkWordTone", cases: { "": "none" } } },
  "responses.workRows.rows[].group": { swift: { name: "WorkRowGroup" } },
  "responses.workRows.rows[].check": { swift: { name: "WorkCheck" } },
  "responses.stepCards.check": { swift: { name: "WorkCheck" } },
  "responses.workRows.forYou.groups[].kind": { swift: { name: "ForYouKind" } },
  "responses.workRows.rows[].need.state": { swift: { name: "NeedState" } },
  "responses.workRows.needs[].rows[].state": { swift: { name: "NeedState" } },
  "responses.workRows.rows[].need.ask": { swift: { name: "WorkAsk" } },
  "responses.workRows.needs[].rows[].ask": { swift: { name: "WorkAsk" } },
  "responses.workRows.rows[].need.group": { swift: { name: "NeedGroupKey" } },
  "responses.workRows.needs[].rows[].group": { swift: { name: "NeedGroupKey" } },
  "responses.workRows.needs[].key": { swift: { name: "NeedGroupKey" } },
  "responses.stepCards.chain": { swift: { name: "StepChain" } },
  "responses.stepCards.cards[].key": { swift: { name: "StepKey" } },
  "responses.stepCards.cards[].state": { swift: { name: "StepState" } },
  "responses.stepCards.cards[].mark": { swift: { name: "StepMark" } },
  "responses.resultDiffFile.file.hunks[].lines[].kind": { swift: { name: "DiffLineKind" } },
  "responses.directChatsList.models[].provider": { swift: { name: "DirectChatProvider", open: true } },
  "responses.directChatsList.threads[].provider": { swift: { name: "DirectChatProvider", open: true } },
  "responses.directChatDetail.thread.provider": { swift: { name: "DirectChatProvider", open: true } },
  "responses.directChatDetail.turns[].switchedFromProvider": { swift: { name: "DirectChatProvider", open: true } },
  "responses.directChatDetail.turns[].tools[].status": { swift: { name: "DirectChatToolStatus" } },
  "responses.directChatDetail.turns[].artifacts[].kind": { swift: { name: "DirectChatArtifactKind" } },
  "responses.directChatDetail.attachments[].kind": { swift: { name: "DirectChatArtifactKind" } },
  "responses.directChatAttached#ok=true.artifact.kind": { swift: { name: "DirectChatArtifactKind" } },
  "responses.directChatShipPreview.mode": { swift: { name: "DirectChatShipMode" } },
  "responses.directChatDetail.ships[].mode": { swift: { name: "DirectChatShipMode" } },
  "responses.directChatShipped#ok=true.ship.mode": { swift: { name: "DirectChatShipMode" } },
  "responses.directChatDetail.ships[].state": { swift: { name: "DirectChatShipState" } },
  "responses.directChatShipped#ok=true.ship.state": { swift: { name: "DirectChatShipState" } },
  "responses.directChatDetail.turns[].status": { swift: { name: "DirectChatTurnStatus" } },
  "responses.directChatsList.threads[].lastStatus": { swift: { name: "DirectChatTurnStatus" } },
  "responses.directChatDetail.thread.lastStatus": { swift: { name: "DirectChatTurnStatus" } },
};

// Rust representation refinements where JSON Schema does not encode bit-width, serde defaults, or redacted Debug.
const RUST_INT_OVERRIDES = {
  "ThreadTerminal.generation": "u64",
  "ThreadTerminal.protocol": "u8",
  "ThreadTerminal.cols": "u16",
  "ThreadTerminal.rows": "u16",
};

const RUST_NUMBER_OVERRIDES = {
  "ChatCardChartPoint.value": "serde_json::Number",
  "RoadmapCard.position": "serde_json::Number",
  "RoadmapItemDetailObject.position": "serde_json::Number",
  "RoadmapColumnSummary.position": "serde_json::Number",
  "RoadmapColumnView.position": "serde_json::Number",
  "RoadmapMoveItemRequest.position": "serde_json::Number",
  "RoadmapConfigColumn.position": "serde_json::Number",
  "RoadmapRankedItem.position": "serde_json::Number",
  "RoadmapQueueSnapshot.position": "serde_json::Number",
  "RoadmapReorderProposalRequest.position": "serde_json::Number",
};

// Fields that keep `#[serde(default)]` (no skip_serializing_if) for backward compatibility with older consoles.
const RUST_SERDE_DEFAULT_FIELDS = new Set([
  "ThreadRow.turn",
  "ThreadRow.ended",
  "ThreadRow.stopPending",
  "ThreadRow.ship",
  "ThreadRow.turnSeq",
  "ThreadRow.shipSeq",
  "WorkRows.limits",
  "StepCards.latestRun",
  "StepCards.models",
  "StepCards.scopeDigest",
  "StepCards.agentChoices",
  "StepCards.pendingAgentChange",
  "StepCards.shell",
  "StepCards.planStopped",
  "StepCards.plan",
  "StepCards.planQueued",
  "StepCards.landing",
  "FileHunks.lineCount",
]);

const RUST_SERDE_DEFAULT_FN = {
  "StepWaiting.attempt": "crate::model_helpers::build_attempt",
  "Waiting.attempt": "crate::model_helpers::build_attempt",
};

const RUST_NO_DENY_UNKNOWN = new Set(["LiveRecord", "StepRecovery"]);
const RUST_NO_DEBUG = new Set(["ApprovalCard", "SessionCookie", "LinkRedemption"]);
const RUST_FORCE_BOOL_OK = new Set(["WindowRead", "WindowMissing"]);

// Collect schemas by walking `engineJsonSchemas()`
function collectModelIR(schemas) {
  const rustTypes = new Map();
  const swiftTypes = new Map();
  const rustEnums = new Map();
  const swiftEnums = new Map();
  const liveRecordKinds = [];

  function registerRustEnum(path, values) {
    const spec = ENUM_SPECS[path]?.rust;
    if (!spec) return null;
    const key = spec.name;
    const norm = JSON.stringify(values);
    if (rustEnums.has(key)) {
      if (rustEnums.get(key).norm !== norm) {
        throw new Error(`Rust enum schema mismatch for ${key} at ${path}`);
      }
      return key;
    }
    rustEnums.set(key, { name: key, values, spec, norm });
    return key;
  }

  function registerSwiftEnum(path, values) {
    const spec = ENUM_SPECS[path]?.swift;
    if (!spec) return null;
    const key = spec.name;
    const norm = JSON.stringify(values);
    if (swiftEnums.has(key)) {
      if (swiftEnums.get(key).norm !== norm) {
        throw new Error(`Swift enum schema mismatch for ${key} at ${path}`);
      }
      return key;
    }
    swiftEnums.set(key, { name: key, values, spec, norm });
    return key;
  }

  function resolveFieldType(rawSchema, fieldPath, rustParentName) {
    const { schema, nullable } = unwrapNullable(rawSchema);
    if (!schema) throw new Error(`Missing schema at ${fieldPath}`);

    // The recursive, untagged NoteText union has a custom decoder in WhatsNew.swift.
    if (rustParentName === "NoteItem" && schema.$ref && /\.(title|sentence)$/.test(fieldPath)) {
      return { rust: "Vec<NotePart>", swift: "[NotePart]", nullable };
    }

    if (schema.enum) {
      const rEnum = registerRustEnum(fieldPath, schema.enum);
      const sEnum = registerSwiftEnum(fieldPath, schema.enum);
      return {
        rust: rEnum ?? "String",
        swift: sEnum ?? "String",
        nullable,
      };
    }

    if (schema.oneOf || schema.anyOf) {
      const entry = PATH_TYPE_NAMES[fieldPath];
      if (!entry) {
        throw new Error(`Unmapped union schema at ${fieldPath}`);
      }
      visitUnion(schema, fieldPath);
      return {
        rust: entry.rust,
        swift: entry.swift,
        nullable,
      };
    }

    if (schema.type === "array") {
      const itemType = resolveFieldType(schema.items, `${fieldPath}[]`, rustParentName);
      return {
        rust: `Vec<${itemType.rust}>`,
        swift: `[${itemType.swift}]`,
        nullable,
      };
    }

    if (schema.type === "object" && schema.properties) {
      const entry = PATH_TYPE_NAMES[fieldPath];
      if (!entry) {
        throw new Error(`Unmapped object schema at ${fieldPath}`);
      }
      visitObject(schema, fieldPath);
      return {
        rust: entry.rust,
        swift: entry.swift,
        nullable,
      };
    }

    if (schema.type === "object" && schema.additionalProperties && typeof schema.additionalProperties === "object") {
      const valType = resolveFieldType(schema.additionalProperties, `${fieldPath}{}`, rustParentName);
      return {
        rust: `std::collections::BTreeMap<String, ${valType.rust}>`,
        swift: `[String: ${valType.swift}]`,
        nullable,
      };
    }

    if (schema.type === "null") {
      return { rust: "String", swift: "String", nullable: true };
    }
    if (schema.type === "string" || schema.const !== undefined && typeof schema.const === "string") {
      return { rust: "String", swift: "String", nullable };
    }
    if (schema.type === "boolean" || typeof schema.const === "boolean") {
      return { rust: "bool", swift: "Bool", nullable };
    }
    if (schema.type === "integer" || (schema.type === "number" && Number.isInteger(schema.const))) {
      const propKey = fieldPath.split(".").pop();
      const rustInt = propKey === "version" ? "u32" : (RUST_INT_OVERRIDES[`${rustParentName}.${propKey}`] ?? "i64");
      return { rust: rustInt, swift: "Int", nullable };
    }
    if (schema.type === "number") {
      const propKey = fieldPath.split(".").pop();
      const rustNum = RUST_NUMBER_OVERRIDES[`${rustParentName}.${propKey}`] ?? "f64";
      return { rust: rustNum, swift: "Double", nullable };
    }

    throw new Error(`Unsupported schema at ${fieldPath}: ${JSON.stringify(schema)}`);
  }

  function visitObject(schema, path) {
    const entry = PATH_TYPE_NAMES[path];
    if (!entry) throw new Error(`Unmapped object path: ${path}`);
    const required = new Set(schema.required ?? []);
    const fields = [];
    for (const [prop, propSchema] of Object.entries(schema.properties ?? {})) {
      const fieldPath = `${path}.${prop}`;
      const fType = resolveFieldType(propSchema, fieldPath, entry.rust);
      const isRequired = required.has(prop);
      fields.push({
        name: prop,
        rawSchema: propSchema,
        isRequired,
        nullable: fType.nullable,
        rustType: fType.rust,
        swiftType: fType.swift,
      });
    }

    const norm = JSON.stringify(normalizeSchemaShape(schema));
    if (entry.rust) {
      if (rustTypes.has(entry.rust)) {
        if (rustTypes.get(entry.rust).norm !== norm) {
          throw new Error(`Rust struct schema conflict for ${entry.rust} at ${path}`);
        }
      } else {
        rustTypes.set(entry.rust, {
          kind: "struct",
          name: entry.rust,
          fields,
          norm,
        });
      }
    }
    if (entry.swift) {
      if (swiftTypes.has(entry.swift)) {
        if (swiftTypes.get(entry.swift).norm !== norm) {
          throw new Error(`Swift struct schema conflict for ${entry.swift} at ${path}`);
        }
      } else {
        swiftTypes.set(entry.swift, {
          kind: "struct",
          name: entry.swift,
          fields,
          norm,
        });
      }
    }
  }

  function visitUnion(schema, path) {
    const entry = PATH_TYPE_NAMES[path];
    if (!entry) throw new Error(`Unmapped union path: ${path}`);
    const branches = schema.oneOf ?? schema.anyOf;
    if (!branches) throw new Error(`Expected branches at ${path}`);
    const norm = JSON.stringify(normalizeSchemaShape(schema));

    if (entry.kind === "tagged_union") {
      const tag = entry.tag;
      const variants = [];
      for (const b of branches) {
        const tagVal = b.properties?.[tag]?.const;
        if (!tagVal) throw new Error(`Missing tag ${tag} const on branch in ${path}`);
        if (path.endsWith(".records[]") && !liveRecordKinds.includes(tagVal)) {
          liveRecordKinds.push(tagVal);
        }
        const branchPath = `${path}#${tagVal}`;
        const required = new Set(b.required ?? []);
        const fields = [];
        for (const [prop, propSchema] of Object.entries(b.properties ?? {})) {
          if (prop === tag) continue;
          const fType = resolveFieldType(propSchema, `${branchPath}.${prop}`, entry.rust);
          fields.push({
            name: prop,
            rawSchema: propSchema,
            isRequired: required.has(prop),
            nullable: fType.nullable,
            rustType: fType.rust,
            swiftType: fType.swift,
          });
        }
        variants.push({ tagValue: tagVal, fields });
      }
      if (entry.rust && !rustTypes.has(entry.rust)) {
        rustTypes.set(entry.rust, { kind: "tagged_union", name: entry.rust, tag, variants, norm });
      }
      if (entry.swift && !swiftTypes.has(entry.swift)) {
        swiftTypes.set(entry.swift, { kind: "tagged_union", name: entry.swift, tag, variants, norm });
      }
      return;
    }

    if (entry.kind === "ok_union") {
      const variants = [];
      for (const b of branches) {
        const okConst = b.properties?.ok?.const;
        if (typeof okConst !== "boolean") throw new Error(`Expected boolean ok.const in ${path}`);
        const branchPath = `${path}#ok=${okConst}`;
        const branchEntry = PATH_TYPE_NAMES[branchPath];
        if (branchEntry?.rust) {
          visitObject(b, branchPath);
        }
        const required = new Set(b.required ?? []);
        const fields = [];
        for (const [prop, propSchema] of Object.entries(b.properties ?? {})) {
          const fType = resolveFieldType(propSchema, `${branchPath}.${prop}`, entry.rust);
          fields.push({
            name: prop,
            rawSchema: propSchema,
            isRequired: required.has(prop),
            nullable: fType.nullable,
            rustType: fType.rust,
            swiftType: fType.swift,
          });
        }
        variants.push({ okConst, fields, structName: branchEntry?.rust ?? null });
      }
      if (entry.rust && !rustTypes.has(entry.rust)) {
        rustTypes.set(entry.rust, { kind: "ok_union", name: entry.rust, variants, norm });
      }
      if (entry.swift && !swiftTypes.has(entry.swift)) {
        swiftTypes.set(entry.swift, { kind: "ok_union", name: entry.swift, variants, norm });
      }
      return;
    }

    throw new Error(`Unsupported union kind at ${path}`);
  }

  for (const [sec, map] of Object.entries(schemas)) {
    for (const [key, rawSchema] of Object.entries(map)) {
      const path = `${sec}.${key}`;
      const { schema } = unwrapNullable(rawSchema);
      if (schema.oneOf || schema.anyOf) {
        visitUnion(schema, path);
      } else if (schema.type === "object") {
        visitObject(schema, path);
      } else {
        throw new Error(`Unsupported root schema at ${path}`);
      }
    }
  }

  if (liveRecordKinds.length > 0) {
    swiftEnums.set("LiveRecordKind", {
      name: "LiveRecordKind",
      values: liveRecordKinds,
      spec: { name: "LiveRecordKind" },
      norm: JSON.stringify(liveRecordKinds),
    });
  }

  return { rustTypes, swiftTypes, rustEnums, swiftEnums };
}

function generateRust(contract, schemas, ir) {
  const digest = contract.engineContractDigest();
  const responses = Object.keys(contract.ENGINE_RESPONSES).sort();
  const groups = [...contract.WORK_ROW_GROUPS];
  const tones = [...contract.WORK_STATUS_TONES];

  const lines = [];
  lines.push("//! @generated by scripts/gen-client-models.mjs — DO NOT EDIT.");
  lines.push("use crate::model_helpers::{FalseOnly, TrueOnly};");
  // The overview is a legacy JSON route outside ENGINE_RESPONSES; keep its owned models out of generated output.
  lines.push("pub use crate::task_overview::*;");
  lines.push("use serde::{Deserialize, Serialize};");
  lines.push("");
  lines.push(`pub const API_VERSION: u32 = ${contract.ENGINE_API_VERSION};`);
  lines.push(`pub const CONTRACT_DIGEST: &str = "${digest}";`);
  lines.push(`pub const CONTRACT_RESPONSES: &[&str] = &[${responses.map(r => `"${r}"`).join(", ")}];`);
  lines.push(`pub const WORK_ROW_GROUPS: &[&str] = &[${groups.map(g => `"${g}"`).join(", ")}];`);
  lines.push(`pub const WORK_STATUS_TONES: &[&str] = &[${tones.map(t => `"${t}"`).join(", ")}];`);
  lines.push("");
  lines.push("pub fn contract_digest() -> String {");
  lines.push("    CONTRACT_DIGEST.to_string()");
  lines.push("}");
  lines.push("");

  lines.push("#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]");
  lines.push("#[serde(untagged)]");
  lines.push("pub enum NotePart { Plain(String), Code { code: String }, Strong { strong: Vec<NotePart> } }");
  lines.push("");

  // Emit closed Rust enums
  for (const e of ir.rustEnums.values()) {
    const derives = e.spec.copyEq
      ? "#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]"
      : "#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]";
    lines.push(derives);
    lines.push(`#[serde(rename_all = "${e.spec.renameAll}")]`);
    lines.push(`pub enum ${e.name} {`);
    for (const val of e.values) {
      const overrideName = e.spec.variants?.[val];
      if (overrideName) {
        lines.push(`    #[serde(rename = "${val}")]`);
        lines.push(`    ${overrideName},`);
      } else {
        lines.push(`    ${toPascalCase(val)},`);
      }
    }
    lines.push("}");
    lines.push("");
  }

  function renderRustField(parentName, f, isEnumVariant) {
    const snake = toSnakeCase(f.name);
    const attrs = [];
    // Box<SessionView> keeps TermStarted's variants close in size (clippy::large_enum_variant); serde reads and writes a Box as its contents.
    const boxed =
      (parentName === "DirectChatShipped" && f.name === "ship") ||
      (parentName === "TermStarted" && f.name === "sessionView") ||
      // Box<DirectChatSlashReceipt> keeps DirectChatStarted variants close in size for the same reason.
      (parentName === "DirectChatStarted" && f.name === "slashCommand");
    const baseType = boxed ? `Box<${f.rustType}>` : f.rustType;
    const isOpt = !f.isRequired || f.nullable;
    const rustType = isOpt ? `Option<${baseType}>` : baseType;

    const defaultKey = `${parentName}.${f.name}`;
    const defaultFn = RUST_SERDE_DEFAULT_FN[defaultKey];

    if (f.name === "familyBuilds" && parentName === "StepCards") {
      attrs.push('#[serde(default, skip_serializing_if = "Vec::is_empty")]');
      const vecType = f.rustType;
      const vis = isEnumVariant ? "" : "pub ";
      return `${attrs.map(a => `    ${a}\n`).join("")}    ${vis}${snake}: ${vecType},`;
    }

    if (defaultFn) {
      attrs.push(`#[serde(default = "${defaultFn}")]`);
    } else if (RUST_SERDE_DEFAULT_FIELDS.has(defaultKey)) {
      attrs.push("#[serde(default)]");
    } else if (!f.isRequired) {
      attrs.push('#[serde(default, skip_serializing_if = "Option::is_none")]');
    }

    const vis = isEnumVariant ? "" : "pub ";
    const attrStr = attrs.map(a => `${isEnumVariant ? "        " : "    "}${a}\n`).join("");
    const indent = isEnumVariant ? "        " : "    ";
    return `${attrStr}${indent}${vis}${snake}: ${rustType},`;
  }

  // Emit structs & unions in deterministic order
  for (const t of ir.rustTypes.values()) {
    if (t.kind === "struct") {
      const noDebug = RUST_NO_DEBUG.has(t.name);
      const deriveList = noDebug
        ? "Clone, PartialEq, Serialize, Deserialize"
        : "Debug, Clone, PartialEq, Serialize, Deserialize";
      lines.push(`#[derive(${deriveList})]`);
      const hasCamel = t.fields.some(f => toSnakeCase(f.name) !== f.name);
      const attributes = [];
      if (!RUST_NO_DENY_UNKNOWN.has(t.name)) attributes.push("deny_unknown_fields");
      if (hasCamel) attributes.push('rename_all = "camelCase"');
      if (attributes.length) lines.push(`#[serde(${attributes.join(", ")})]`);
      lines.push(`pub struct ${t.name} {`);
      for (const f of t.fields) {
        if (f.name === "ok" && !RUST_FORCE_BOOL_OK.has(t.name) && f.rawSchema?.const === true) {
          lines.push("    pub ok: bool,");
          continue;
        }
        lines.push(renderRustField(t.name, f, false));
      }
      // Optional display-only compatibility field used by the thread timeline, outside the engine contract.
      if (t.name === "ThreadTurn") lines.push('    #[serde(default, skip_serializing_if = "Option::is_none")]\n    pub switched_from_provider: Option<String>,');
      lines.push("}");
      lines.push("");
    } else if (t.kind === "tagged_union") {
      lines.push("#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]");
      const strict = RUST_NO_DENY_UNKNOWN.has(t.name) ? "" : ", deny_unknown_fields";
      lines.push(`#[serde(tag = "${t.tag}", rename_all = "lowercase"${strict})]`);
      lines.push(`pub enum ${t.name} {`);
      for (const v of t.variants) {
        const varName = toPascalCase(v.tagValue);
        const hasCamel = v.fields.some(f => toSnakeCase(f.name) !== f.name);
        if (hasCamel) {
          lines.push('    #[serde(rename_all = "camelCase")]');
        }
        if (v.fields.length === 0) {
          lines.push(`    ${varName} {},`);
        } else {
          lines.push(`    ${varName} {`);
          for (const f of v.fields) {
            lines.push(renderRustField(t.name, f, true));
          }
          // Live records also carry the legacy overview's sanitized checklist. Never authority or evidence.
          if (t.name === "LiveRecord" && v.tagValue === "step") lines.push('        #[serde(default, skip_serializing_if = "Option::is_none")]\n        checklist: Option<Vec<OverviewChecklistItem>>,');
          lines.push("    },");
        }
      }
      lines.push("}");
      lines.push("");
    } else if (t.kind === "ok_union") {
      lines.push("#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]");
      lines.push("#[serde(untagged)]");
      lines.push(`pub enum ${t.name} {`);
      if (t.name === "Window") {
        lines.push("    Read(WindowRead),");
        lines.push("    Missing(WindowMissing),");
      } else {
        for (const v of t.variants) {
          const variantName =
            t.name === "TaskResultReport"
              ? v.okConst ? "Ok" : "Problem"
              : t.name === "TermStarted" || t.name === "DirectChatStarted"
                ? v.okConst ? "Started" : "Refused"
                : v.okConst ? "Ok" : "Refused";
          const hasCamel = v.fields.some(f => toSnakeCase(f.name) !== f.name);
          if (hasCamel) {
            lines.push('    #[serde(rename_all = "camelCase")]');
          }
          lines.push(`    ${variantName} {`);
          for (const f of v.fields) {
            if (f.name === "ok") {
              lines.push(`        ok: ${v.okConst ? "TrueOnly" : "FalseOnly"},`);
            } else {
              lines.push(renderRustField(t.name, f, true));
            }
          }
          lines.push("    },");
        }
      }
      lines.push("}");
      lines.push("");
    }
  }

  const rawRust = lines.join("\n") + "\n";
  let formatted = rawRust;
  try {
    formatted = execFileSync("rustfmt", ["--edition", "2021"], {
      input: rawRust,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch {
    // Fallback to raw generated Rust when rustfmt is not configured on the host.
  }
  return {
    modelsRs: formatted,
    digestTxt: `${digest}\n`,
  };
}

// Swift-specific generation helpers
const SWIFT_IDENTIFIABLE_KEY = {
  NeedRow: "id",
  WorkRow: "id",
  StepCard: 'key.rawValue + ":" + label',
  ResultDiffEntry: "file",
  ApprovalTerm: '"\\(label)-\\(words)"',
  Automation: "id",
  AutomationTrigger: "id",
  AgentRow: "id",
  ModelRoleSummary: "key",
  ModelChoice: "provider",
  AgentPreset: "agent",
  LeadChatCard: "id",
  LeadChatLink: '"\\(label)|\\(href)"',
  LeadMessage: "id",
  LeadQueuedMessage: "id",
  LeadEarlierConversation: "id",
  TurboScope: "id",
  TurboStep: "id",
  TurboRequest: "id",
  DirectChatTool: "id",
  DirectChatArtifact: "id",
  DirectChatShipSummary: "id",
  DirectChatTurn: "id",
  DirectChatSummary: "id",
  TerminalSummary: "id",
  TaskResultReportItem: '"\\(title)-\\(url)"',
  TaskResultReportFollowUp: "title",
  TaskResultReportShot: "file",
  TaskResultScreenshot: "url",
  RoadmapColumnView: "id",
  RoadmapGroupView: "id",
  RoadmapColumnSummary: "id",
  RoadmapCard: "id",
  RoadmapItem: "id",
  RoadmapComment: "id",
  RoadmapSchemaDef: "id",
};

// Companion enrichment fields & compatibility adjustments for Swift
const SWIFT_COMPANION_ENRICHMENTS = {
  StepCards: [
    { name: "passkey", swiftType: "StepPasskeyHints", optional: true },
  ],
  ResultDiff: [
    { name: "source", swiftType: "String", optional: true },
    { name: "current", swiftType: "Bool", optional: true },
  ],
};

// Fields kept optional in Swift for older companion RPC compatibility (per existing ios EngineAPIModels.swift)
const SWIFT_COMPAT_OPTIONAL_FIELDS = new Set([
  "WhatsNew.currentYear",
  "StepCards.latestRun",
  "StepCards.models",
  "StepCards.scopeDigest",
  "StepCards.agentChoices",
  "StepCards.pendingAgentChange",
  "StepCards.shell",
  "StepCards.planStopped",
  "StepCards.plan",
  "StepCards.planQueued",
  "StepCards.landing",
  "StepCards.room",
  "StepReview.accept",
  "WorkRow.rank",
  "WorkWaiting.attempt",
  "StepWaiting.attempt",
]);

function swiftDefaultExpr(structName, f) {
  const isOpt = !f.isRequired || f.nullable || SWIFT_COMPAT_OPTIONAL_FIELDS.has(`${structName}.${f.name}`);
  if (isOpt) return "nil";
  if (f.name === "version" && f.swiftType === "Int") return "1";
  if (f.swiftType.startsWith("[") && f.swiftType.endsWith("]")) {
    return f.swiftType.includes(":") ? "[:]" : "[]";
  }
  return null;
}

function generateSwift(contract, schemas, ir) {
  const digest = contract.engineContractDigest();
  const out = [];

  out.push("import Foundation");
  out.push("");
  out.push("public protocol OpenWireEnum: RawRepresentable, Codable, Sendable, Hashable where RawValue == String {");
  out.push("    static var other: Self { get }");
  out.push("}");
  out.push("");
  out.push("extension OpenWireEnum {");
  out.push("    public init(from decoder: Decoder) throws {");
  out.push("        let raw = try decoder.singleValueContainer().decode(String.self)");
  out.push("        self = Self(rawValue: raw) ?? Self.other");
  out.push("    }");
  out.push("");
  out.push("    public func encode(to encoder: Encoder) throws {");
  out.push("        var c = encoder.singleValueContainer()");
  out.push("        try c.encode(rawValue)");
  out.push("    }");
  out.push("}");
  out.push("");
  out.push("public enum EngineContractDigest {");
  out.push(`    public static let engineContractDigest = "${digest}"`);
  out.push(`    public static let engineAPIVersion = ${contract.ENGINE_API_VERSION}`);
  out.push("}");
  out.push("");
  out.push("public enum EngineAPIConstants {");
  out.push(`    public static let diffContextMax = ${contract.DIFF_CONTEXT_MAX}`);
  out.push("}");
  out.push("");

  // Emit OpenWireEnums
  for (const e of ir.swiftEnums.values()) {
    if (e.spec.open) {
      out.push("/// An open set of ids: one this client doesn't know keeps its raw string and is sent back unchanged.");
      out.push(`public struct ${e.name}: RawRepresentable, Codable, Sendable, Hashable, ExpressibleByStringLiteral {`);
      out.push("    public let rawValue: String");
      out.push("");
      out.push("    public init(rawValue: String) { self.rawValue = rawValue }");
      out.push("    public init(stringLiteral value: String) { self.rawValue = value }");
      out.push("");
      out.push("    public init(from decoder: Decoder) throws {");
      out.push("        rawValue = try decoder.singleValueContainer().decode(String.self)");
      out.push("    }");
      out.push("");
      out.push("    public func encode(to encoder: Encoder) throws {");
      out.push("        var c = encoder.singleValueContainer()");
      out.push("        try c.encode(rawValue)");
      out.push("    }");
      out.push("");
      for (const val of e.values) out.push(`    public static let ${escapeSwiftIdent(toCamelCase(val))} = ${e.name}(rawValue: "${val}")`);
      out.push(`    public static let known: [${e.name}] = [${e.values.map(val => `.${escapeSwiftIdent(toCamelCase(val))}`).join(", ")}]`);
      out.push("    public var isKnown: Bool { Self.known.contains(self) }");
      out.push("}");
      out.push("");
      continue;
    }
    out.push(`public enum ${e.name}: String, OpenWireEnum {`);
    const emitted = new Set();
    for (const val of e.values) {
      const overrideName = e.spec.cases?.[val];
      const caseName = overrideName ?? toCamelCase(val);
      emitted.add(caseName);
      if (caseName === val) {
        out.push(`    case ${escapeSwiftIdent(caseName)}`);
      } else {
        out.push(`    case ${escapeSwiftIdent(caseName)} = "${val}"`);
      }
    }
    if (!emitted.has("other")) {
      out.push("    case other");
    }
    out.push("}");
    out.push("");
  }

  // Emit companion enrichment supporting types (passkey, finish, question)
  out.push("public struct StepPasskeyHints: Codable, Equatable, Sendable {");
  out.push("    public let protectedWork: Bool?");
  out.push("    public let release: Bool?");
  out.push("    public let protectedPaths: [String]?");
  out.push("");
  out.push("    public init(protectedWork: Bool? = nil, release: Bool? = nil, protectedPaths: [String]? = nil) {");
  out.push("        self.protectedWork = protectedWork");
  out.push("        self.release = release");
  out.push("        self.protectedPaths = protectedPaths");
  out.push("    }");
  out.push("");
  out.push("    public init(from decoder: Decoder) throws {");
  out.push("        let c = try decoder.container(keyedBy: CodingKeys.self)");
  out.push("        protectedWork = try? c.decodeIfPresent(Bool.self, forKey: .protectedWork)");
  out.push("        release = try? c.decodeIfPresent(Bool.self, forKey: .release)");
  out.push("        protectedPaths = try? c.decodeIfPresent([String].self, forKey: .protectedPaths)");
  out.push("    }");
  out.push("}");
  out.push("");

  out.push("public struct StepFinish: Codable, Equatable, Sendable {");
  out.push("    public struct Kept: Codable, Equatable, Sendable {");
  out.push("        public let commit: String");
  out.push("        public let branch: String");
  out.push("        public let command: String?");
  out.push("");
  out.push("        public init(commit: String, branch: String, command: String? = nil) {");
  out.push("            self.commit = commit");
  out.push("            self.branch = branch");
  out.push("            self.command = command");
  out.push("        }");
  out.push("    }");
  out.push("");
  out.push("    public let step: String");
  out.push("    public let canAct: Bool");
  out.push("    public let accepted: Bool?");
  out.push("    public let run: Int?");
  out.push("    public let receipt: String?");
  out.push("    public let target: String?");
  out.push("    public let pr: Int?");
  out.push("    public let url: String?");
  out.push("    public let state: String?");
  out.push("    public let label: String?");
  out.push("    public let detail: String?");
  out.push("    public let method: String?");
  out.push("    public let base: String?");
  out.push("    public let canMerge: Bool?");
  out.push("    public let anyway: String?");
  out.push("    public let mergeCommit: String?");
  out.push("    public let branch: String?");
  out.push("    public let landed: String?");
  out.push("    public let canLand: Bool?");
  out.push("    public let canUndo: Bool?");
  out.push("    public let kept: Kept?");
  out.push("");
  out.push("    public init(");
  out.push("        step: String, canAct: Bool, accepted: Bool? = nil, run: Int? = nil, receipt: String? = nil, target: String? = nil, pr: Int? = nil,");
  out.push("        url: String? = nil, state: String? = nil, label: String? = nil, detail: String? = nil, method: String? = nil, base: String? = nil,");
  out.push("        canMerge: Bool? = nil, anyway: String? = nil, mergeCommit: String? = nil, branch: String? = nil, landed: String? = nil,");
  out.push("        canLand: Bool? = nil, canUndo: Bool? = nil, kept: Kept? = nil");
  out.push("    ) {");
  out.push("        self.step = step");
  out.push("        self.canAct = canAct");
  out.push("        self.accepted = accepted");
  out.push("        self.run = run");
  out.push("        self.receipt = receipt");
  out.push("        self.target = target");
  out.push("        self.pr = pr");
  out.push("        self.url = url");
  out.push("        self.state = state");
  out.push("        self.label = label");
  out.push("        self.detail = detail");
  out.push("        self.method = method");
  out.push("        self.base = base");
  out.push("        self.canMerge = canMerge");
  out.push("        self.anyway = anyway");
  out.push("        self.mergeCommit = mergeCommit");
  out.push("        self.branch = branch");
  out.push("        self.landed = landed");
  out.push("        self.canLand = canLand");
  out.push("        self.canUndo = canUndo");
  out.push("        self.kept = kept");
  out.push("    }");
  out.push("");
  out.push("    public init(from decoder: Decoder) throws {");
  out.push("        let c = try decoder.container(keyedBy: CodingKeys.self)");
  out.push("        step = try c.decode(String.self, forKey: .step)");
  out.push("        canAct = (try? c.decodeIfPresent(Bool.self, forKey: .canAct)) ?? false");
  out.push("        accepted = try? c.decodeIfPresent(Bool.self, forKey: .accepted)");
  out.push("        run = try? c.decodeIfPresent(Int.self, forKey: .run)");
  out.push("        receipt = try? c.decodeIfPresent(String.self, forKey: .receipt)");
  out.push("        target = try? c.decodeIfPresent(String.self, forKey: .target)");
  out.push("        pr = try? c.decodeIfPresent(Int.self, forKey: .pr)");
  out.push("        url = try? c.decodeIfPresent(String.self, forKey: .url)");
  out.push("        state = try? c.decodeIfPresent(String.self, forKey: .state)");
  out.push("        label = try? c.decodeIfPresent(String.self, forKey: .label)");
  out.push("        detail = try? c.decodeIfPresent(String.self, forKey: .detail)");
  out.push("        method = try? c.decodeIfPresent(String.self, forKey: .method)");
  out.push("        base = try? c.decodeIfPresent(String.self, forKey: .base)");
  out.push("        canMerge = try? c.decodeIfPresent(Bool.self, forKey: .canMerge)");
  out.push("        anyway = try? c.decodeIfPresent(String.self, forKey: .anyway)");
  out.push("        mergeCommit = try? c.decodeIfPresent(String.self, forKey: .mergeCommit)");
  out.push("        branch = try? c.decodeIfPresent(String.self, forKey: .branch)");
  out.push("        landed = try? c.decodeIfPresent(String.self, forKey: .landed)");
  out.push("        canLand = try? c.decodeIfPresent(Bool.self, forKey: .canLand)");
  out.push("        canUndo = try? c.decodeIfPresent(Bool.self, forKey: .canUndo)");
  out.push("        kept = try? c.decodeIfPresent(Kept.self, forKey: .kept)");
  out.push("    }");
  out.push("}");
  out.push("");

  out.push("public struct StepQuestion: Codable, Equatable, Sendable {");
  out.push("    public struct Option: Codable, Equatable, Sendable, Identifiable {");
  out.push("        public let id: String");
  out.push("        public let label: String");
  out.push("        public let consequence: String");
  out.push("        public let recommended: Bool");
  out.push("        public let reversible: Bool");
  out.push("");
  out.push("        public init(id: String, label: String, consequence: String, recommended: Bool, reversible: Bool) {");
  out.push("            self.id = id");
  out.push("            self.label = label");
  out.push("            self.consequence = consequence");
  out.push("            self.recommended = recommended");
  out.push("            self.reversible = reversible");
  out.push("        }");
  out.push("");
  out.push("        private enum CodingKeys: String, CodingKey { case id, label, consequence, recommended, reversible }");
  out.push("");
  out.push("        public init(from decoder: Decoder) throws {");
  out.push("            let c = try decoder.container(keyedBy: CodingKeys.self)");
  out.push("            id = try c.decode(String.self, forKey: .id)");
  out.push("            label = try c.decode(String.self, forKey: .label)");
  out.push('            consequence = (try? c.decodeIfPresent(String.self, forKey: .consequence)) ?? ""');
  out.push("            recommended = (try? c.decodeIfPresent(Bool.self, forKey: .recommended)) ?? false");
  out.push("            reversible = (try? c.decodeIfPresent(Bool.self, forKey: .reversible)) ?? true");
  out.push("        }");
  out.push("    }");
  out.push("");
  out.push("    public let id: Int");
  out.push("    public let text: String");
  out.push("    public let recap: String");
  out.push("    public let agent: String?");
  out.push("    public let options: [Option]");
  out.push("");
  out.push("    public init(id: Int, text: String, recap: String, agent: String? = nil, options: [Option]) {");
  out.push("        self.id = id");
  out.push("        self.text = text");
  out.push("        self.recap = recap");
  out.push("        self.agent = agent");
  out.push("        self.options = options");
  out.push("    }");
  out.push("}");
  out.push("");

  // Emit LiveSessionId + LiveRecord + LiveSessionRef + LiveWindow
  out.push("public enum LiveSessionId: Codable, Equatable, Sendable {");
  out.push("    case run(Int)");
  out.push("    case thread(String)");
  out.push("");
  out.push("    public init(from decoder: Decoder) throws {");
  out.push("        let c = try decoder.singleValueContainer()");
  out.push("        if let n = try? c.decode(Int.self) {");
  out.push("            self = .run(n)");
  out.push("        } else {");
  out.push("            self = .thread(try c.decode(String.self))");
  out.push("        }");
  out.push("    }");
  out.push("");
  out.push("    public func encode(to encoder: Encoder) throws {");
  out.push("        var c = encoder.singleValueContainer()");
  out.push("        switch self {");
  out.push("        case .run(let n): try c.encode(n)");
  out.push("        case .thread(let s): try c.encode(s)");
  out.push("        }");
  out.push("    }");
  out.push("}");
  out.push("");

  // Nested types map (e.g., NeedQuestion.Option, ApprovalTerms.Row, ApprovalTerms.Usual, StepReview.Accept)
  const nestedByParent = new Map();
  for (const [name, t] of ir.swiftTypes.entries()) {
    if (name.includes(".")) {
      const [parent, child] = name.split(".");
      if (!nestedByParent.has(parent)) nestedByParent.set(parent, []);
      nestedByParent.get(parent).push({ childName: child, fullName: name, typeDef: t });
    }
  }

  function renderSwiftStructBody(structName, fullName, fields, indent = "") {
    const enrichments = SWIFT_COMPANION_ENRICHMENTS[fullName] ?? [];
    const allFields = [
      ...fields.map(f => ({
        name: f.name,
        swiftType: f.swiftType,
        optional: !f.isRequired || f.nullable || SWIFT_COMPAT_OPTIONAL_FIELDS.has(`${fullName}.${f.name}`),
        defaultExpr: swiftDefaultExpr(fullName, f),
      })),
      ...enrichments.map(e => ({
        name: e.name,
        swiftType: e.swiftType,
        optional: e.optional,
        defaultExpr: "nil",
      })),
    ];

    if (fullName === "StepCards") allFields.sort((a, b) => Number(a.name === "finish") - Number(b.name === "finish"));

    const idExpr = SWIFT_IDENTIFIABLE_KEY[fullName];
    const isDirectChatModelOption = fullName === "DirectChatModelOption";
    const conformances = ["Codable", "Equatable", "Sendable"];
    if (idExpr || isDirectChatModelOption) conformances.push("Identifiable");

    const lines = [];
    lines.push(`${indent}public struct ${structName}: ${conformances.join(", ")} {`);

    // Companion reads enrich these rows after engine projection (companion/reads.ts).
    // Preserve the phone-only fields when regenerating the shared models.
    if (fullName === "WorkRow") lines.push(`${indent}    public var threadAgent: String?`, `${indent}    public var threadRun: Int?`);
    if (fullName === "NeedRow" || fullName === "WorkRow") lines.push(`${indent}    public var familyStamp: String?`);
    if (fullName === "NeedRow") lines.push(`${indent}    public var restoreTask: String?`);

    // Nested structs if any
    const nested = nestedByParent.get(fullName) ?? [];
    for (const n of nested) {
      lines.push(...renderSwiftStructBody(n.childName, n.fullName, n.typeDef.fields, `${indent}    `));
      lines.push("");
    }

    if (idExpr && idExpr !== "id") {
      lines.push(`${indent}    public var id: ${fullName === "ResultDiffEntry" ? "Int" : "String"} { ${idExpr} }`);
    }
    if (isDirectChatModelOption) {
      lines.push(`${indent}    public var id: String { "\\(provider.rawValue):\\(modelId)" }`);
    }

    for (const f of allFields) {
      const propName = isDirectChatModelOption && f.name === "id" ? "modelId" : f.name;
      const binding = fullName === "WorkRow" && (propName === "age" || propName === "detail") ? "var" : "let";
      lines.push(`${indent}    public ${binding} ${escapeSwiftIdent(propName)}: ${f.swiftType}${f.optional ? "?" : ""}`);
    }

    if (isDirectChatModelOption) {
      lines.push("");
      lines.push(`${indent}    enum CodingKeys: String, CodingKey {`);
      lines.push(`${indent}        case provider`);
      lines.push(`${indent}        case modelId = "id"`);
      lines.push(`${indent}        case label, efforts, defaultEffort, contextWindow`);
      lines.push(`${indent}    }`);
    }

    lines.push("");
    const initParams = allFields.map(f => {
      const paramType = `${f.swiftType}${f.optional ? "?" : ""}`;
      const def = f.defaultExpr ? ` = ${f.defaultExpr}` : "";
      return `${escapeSwiftIdent(f.name)}: ${paramType}${def}`;
    });
    lines.push(`${indent}    public init(${initParams.join(", ")}) {`);
    for (const f of allFields) {
      const propName = isDirectChatModelOption && f.name === "id" ? "modelId" : f.name;
      lines.push(`${indent}        self.${escapeSwiftIdent(propName)} = ${escapeSwiftIdent(f.name)}`);
    }
    lines.push(`${indent}    }`);

    // A partial changelog can omit a section, an item's sentence or a page of versions.
    if (["WhatsNew", "UpdateVersion", "NoteItem"].includes(fullName)) {
      lines.push("", "    public init(from decoder: Decoder) throws {", "        let c = try decoder.container(keyedBy: CodingKeys.self)");
      for (const f of allFields) {
        const empty = f.defaultExpr === "[]";
        const decode = f.optional || empty ? "decodeIfPresent" : "decode";
        lines.push(`        ${f.name} = try c.${decode}(${f.swiftType}.self, forKey: .${f.name})${empty ? " ?? []" : ""}`);
      }
      lines.push("    }");
    }

    if (fullName === "StepCards") {
      lines.push("");
      lines.push(`${indent}    public var waitingTerms: ApprovalTerms? {`);
      lines.push(`${indent}        cards?.first(where: { $0.key == .approve && $0.terms != nil })?.terms`);
      lines.push(`${indent}    }`);
    }

    lines.push(`${indent}}`);
    return lines;
  }

  for (const [name, t] of ir.swiftTypes.entries()) {
    if (name.includes(".") || name === "StepQuestion" || name === "StepFinish") continue;

    if (name === "DiffLine") {
      out.push("public struct DiffLine: Codable, Equatable, Sendable, Identifiable {");
      out.push("    public let id = UUID()");
      out.push("    public let kind: DiffLineKind");
      out.push("    public let text: String");
      out.push("    public let oldLine: Int?");
      out.push("    public let newLine: Int?");
      out.push("");
      out.push("    enum CodingKeys: String, CodingKey {");
      out.push("        case kind, text, oldLine, newLine");
      out.push("    }");
      out.push("");
      out.push("    public init(kind: DiffLineKind, text: String, oldLine: Int? = nil, newLine: Int? = nil) {");
      out.push("        self.kind = kind");
      out.push("        self.text = text");
      out.push("        self.oldLine = oldLine");
      out.push("        self.newLine = newLine");
      out.push("    }");
      out.push("");
      out.push("    public init(kind: String, text: String, oldLine: Int? = nil, newLine: Int? = nil) {");
      out.push("        let normalized = kind.lowercased()");
      out.push("        let resolved: DiffLineKind");
      out.push("        switch normalized {");
      out.push('        case "addition", "add", "+": resolved = .addition');
      out.push('        case "deletion", "del", "-": resolved = .deletion');
      out.push('        case "context", "ctx", " ": resolved = .context');
      out.push('        case "meta": resolved = .meta');
      out.push("        default: resolved = DiffLineKind(rawValue: normalized) ?? .other");
      out.push("        }");
      out.push("        self.kind = resolved");
      out.push("        self.text = text");
      out.push("        self.oldLine = oldLine");
      out.push("        self.newLine = newLine");
      out.push("    }");
      out.push("");
      out.push("    public var isAddition: Bool { kind == .addition }");
      out.push("    public var isDeletion: Bool { kind == .deletion }");
      out.push("    public var isMeta: Bool { kind == .meta }");
      out.push("");
      out.push("    public static func == (lhs: DiffLine, rhs: DiffLine) -> Bool {");
      out.push("        lhs.kind == rhs.kind && lhs.text == rhs.text && lhs.oldLine == rhs.oldLine && lhs.newLine == rhs.newLine");
      out.push("    }");
      out.push("}");
      out.push("");
      continue;
    }

    if (name === "DiffHunk") {
      out.push("public struct DiffHunk: Codable, Equatable, Sendable, Identifiable {");
      out.push("    public let id = UUID()");
      out.push("    public let header: String");
      out.push("    public let lines: [DiffLine]");
      out.push("");
      out.push("    enum CodingKeys: String, CodingKey {");
      out.push("        case header, lines");
      out.push("    }");
      out.push("");
      out.push("    public init(header: String, lines: [DiffLine]) {");
      out.push("        self.header = header");
      out.push("        self.lines = lines");
      out.push("    }");
      out.push("");
      out.push("    public static func == (lhs: DiffHunk, rhs: DiffHunk) -> Bool {");
      out.push("        lhs.header == rhs.header && lhs.lines == rhs.lines");
      out.push("    }");
      out.push("}");
      out.push("");
      continue;
    }

    if (name === "LiveSessionRef") {
      out.push("public struct LiveSessionRef: Codable, Equatable, Sendable {");
      out.push("    public let kind: String");
      out.push("    public let id: LiveSessionId");
      out.push("    public let task: String?");
      out.push("");
      out.push("    public init(kind: String, id: LiveSessionId, task: String? = nil) {");
      out.push("        self.kind = kind");
      out.push("        self.id = id");
      out.push("        self.task = task");
      out.push("    }");
      out.push("}");
      out.push("");
      continue;
    }

    if (name === "LiveRecord") {
      out.push("public struct LiveRecord: Codable, Equatable, Sendable {");
      out.push("    public let kind: LiveRecordKind");
      out.push("    public let at: String?");
      out.push("    public let text: [String]?");
      out.push("    public let stepId: String?");
      out.push("    public let stepKind: String?");
      out.push("    public let target: String?");
      out.push("    public let once: Bool?");
      out.push("    public let ok: Bool?");
      out.push("    public let out: [String]?");
      out.push("    public let stream: Int?");
      out.push("    public let detail: String?");
      out.push("    public let parent: String?");
      out.push("    public let via: Int?");
      out.push("    public let desc: String?");
      out.push("    public let dropped: Int?");
      out.push("");
      out.push("    enum CodingKeys: String, CodingKey {");
      out.push("        case k, at, t, id, kind, target, once, ok, out, s, detail, parent, via, desc, dropped");
      out.push("    }");
      out.push("");
      out.push("    public init(");
      out.push("        kind: LiveRecordKind, at: String? = nil, text: [String]? = nil, stepId: String? = nil,");
      out.push("        stepKind: String? = nil, target: String? = nil, once: Bool? = nil, ok: Bool? = nil, out: [String]? = nil,");
      out.push("        stream: Int? = nil, detail: String? = nil, parent: String? = nil, via: Int? = nil, desc: String? = nil, dropped: Int? = nil");
      out.push("    ) {");
      out.push("        self.kind = kind");
      out.push("        self.at = at");
      out.push("        self.text = text");
      out.push("        self.stepId = stepId");
      out.push("        self.stepKind = stepKind");
      out.push("        self.target = target");
      out.push("        self.once = once");
      out.push("        self.ok = ok");
      out.push("        self.out = out");
      out.push("        self.stream = stream");
      out.push("        self.detail = detail");
      out.push("        self.parent = parent");
      out.push("        self.via = via");
      out.push("        self.desc = desc");
      out.push("        self.dropped = dropped");
      out.push("    }");
      out.push("");
      out.push("    public init(from decoder: Decoder) throws {");
      out.push("        let c = try decoder.container(keyedBy: CodingKeys.self)");
      out.push("        kind = try c.decode(LiveRecordKind.self, forKey: .k)");
      out.push("        at = try c.decodeIfPresent(String.self, forKey: .at)");
      out.push("        text = try c.decodeIfPresent([String].self, forKey: .t)");
      out.push("        stepId = try c.decodeIfPresent(String.self, forKey: .id)");
      out.push("        stepKind = try c.decodeIfPresent(String.self, forKey: .kind)");
      out.push("        target = try c.decodeIfPresent(String.self, forKey: .target)");
      out.push("        once = try c.decodeIfPresent(Bool.self, forKey: .once)");
      out.push("        ok = try c.decodeIfPresent(Bool.self, forKey: .ok)");
      out.push("        out = try c.decodeIfPresent([String].self, forKey: .out)");
      out.push("        stream = try c.decodeIfPresent(Int.self, forKey: .s)");
      out.push("        detail = try c.decodeIfPresent(String.self, forKey: .detail)");
      out.push("        parent = try c.decodeIfPresent(String.self, forKey: .parent)");
      out.push("        via = try c.decodeIfPresent(Int.self, forKey: .via)");
      out.push("        desc = try c.decodeIfPresent(String.self, forKey: .desc)");
      out.push("        dropped = try c.decodeIfPresent(Int.self, forKey: .dropped)");
      out.push("    }");
      out.push("");
      out.push("    public func encode(to encoder: Encoder) throws {");
      out.push("        var c = encoder.container(keyedBy: CodingKeys.self)");
      out.push("        try c.encode(kind, forKey: .k)");
      out.push("        try c.encodeIfPresent(at, forKey: .at)");
      out.push("        try c.encodeIfPresent(text, forKey: .t)");
      out.push("        try c.encodeIfPresent(stepId, forKey: .id)");
      out.push("        try c.encodeIfPresent(stepKind, forKey: .kind)");
      out.push("        try c.encodeIfPresent(target, forKey: .target)");
      out.push("        try c.encodeIfPresent(once, forKey: .once)");
      out.push("        try c.encodeIfPresent(ok, forKey: .ok)");
      out.push("        try c.encodeIfPresent(out, forKey: .out)");
      out.push("        try c.encodeIfPresent(stream, forKey: .s)");
      out.push("        try c.encodeIfPresent(detail, forKey: .detail)");
      out.push("        try c.encodeIfPresent(parent, forKey: .parent)");
      out.push("        try c.encodeIfPresent(via, forKey: .via)");
      out.push("        try c.encodeIfPresent(desc, forKey: .desc)");
      out.push("        try c.encodeIfPresent(dropped, forKey: .dropped)");
      out.push("    }");
      out.push("}");
      out.push("");
      continue;
    }

    if (t.kind === "tagged_union" && name !== "LeadCardPrimary") {
      const tag = t.tag;
      out.push(`public enum ${name}: Codable, Equatable, Sendable {`);
      for (const v of t.variants) {
        if (v.fields.length === 0) {
          out.push(`    case ${v.tagValue}`);
        } else {
          const params = v.fields.map(f => `${f.name}: ${f.swiftType}${(!f.isRequired || f.nullable) ? (f.isRequired ? "?" : "? = nil") : ""}`);
          out.push(`    case ${v.tagValue}(${params.join(", ")})`);
        }
      }
      out.push("    case other(String)");
      out.push("");
      const allKeys = new Set([tag]);
      for (const v of t.variants) {
        for (const f of v.fields) allKeys.add(f.name);
      }
      out.push(`    private enum CodingKeys: String, CodingKey { case ${[...allKeys].join(", ")} }`);
      out.push("");
      out.push("    public init(from decoder: Decoder) throws {");
      out.push("        let c = try decoder.container(keyedBy: CodingKeys.self)");
      out.push(`        let ${tag} = try c.decode(String.self, forKey: .${tag})`);
      out.push(`        switch ${tag} {`);
      for (const v of t.variants) {
        if (v.fields.length === 0) {
          out.push(`        case "${v.tagValue}": self = .${v.tagValue}`);
        } else {
          const decs = v.fields.map(f => {
            const isOpt = !f.isRequired || f.nullable;
            const fn = isOpt ? "decodeIfPresent" : "decode";
            return `${f.name}: try c.${fn}(${f.swiftType}.self, forKey: .${f.name})`;
          });
          out.push(`        case "${v.tagValue}":`);
          out.push(`            self = .${v.tagValue}(${decs.join(", ")})`);
        }
      }
      out.push(`        default: self = .other(${tag})`);
      out.push("        }");
      out.push("    }");
      out.push("");
      out.push("    public func encode(to encoder: Encoder) throws {");
      out.push("        var c = encoder.container(keyedBy: CodingKeys.self)");
      out.push("        switch self {");
      for (const v of t.variants) {
        if (v.fields.length === 0) {
          out.push(`        case .${v.tagValue}:`);
          out.push(`            try c.encode("${v.tagValue}", forKey: .${tag})`);
        } else {
          const bindings = v.fields.map(f => `let ${f.name}`);
          out.push(`        case .${v.tagValue}(${bindings.join(", ")}):`);
          out.push(`            try c.encode("${v.tagValue}", forKey: .${tag})`);
          for (const f of v.fields) {
            const isOpt = !f.isRequired || f.nullable;
            if (isOpt) {
              out.push(`            try c.encodeIfPresent(${f.name}, forKey: .${f.name})`);
            } else {
              out.push(`            try c.encode(${f.name}, forKey: .${f.name})`);
            }
          }
        }
      }
      out.push(`        case .other(let ${tag}):`);
      out.push(`            try c.encode(${tag}, forKey: .${tag})`);
      out.push("        }");
      out.push("    }");
      out.push("}");
      out.push("");
      continue;
    }

    if (name === "LeadCardPrimary") {
      out.push("public struct LeadCardPrimary: Codable, Equatable, Sendable {");
      out.push("    public let kind: String");
      out.push("    public let label: String");
      out.push("    public let irreversible: Bool");
      out.push("    public let native: Bool");
      out.push("    public let href: String?");
      out.push("    public let task: String?");
      out.push("    public let tab: String?");
      out.push("");
      out.push("    public init(");
      out.push("        kind: String, label: String, irreversible: Bool = false, native: Bool = false,");
      out.push("        href: String? = nil, task: String? = nil, tab: String? = nil");
      out.push("    ) {");
      out.push("        self.kind = kind");
      out.push("        self.label = label");
      out.push("        self.irreversible = irreversible");
      out.push("        self.native = native");
      out.push("        self.href = href");
      out.push("        self.task = task");
      out.push("        self.tab = tab");
      out.push("    }");
      out.push("");
      out.push("    public init(from decoder: Decoder) throws {");
      out.push("        let c = try decoder.container(keyedBy: CodingKeys.self)");
      out.push("        kind = try c.decode(String.self, forKey: .kind)");
      out.push("        label = try c.decode(String.self, forKey: .label)");
      out.push("        irreversible = (try? c.decodeIfPresent(Bool.self, forKey: .irreversible)) ?? false");
      out.push("        native = (try? c.decodeIfPresent(Bool.self, forKey: .native)) ?? false");
      out.push("        href = try? c.decodeIfPresent(String.self, forKey: .href)");
      out.push("        task = try? c.decodeIfPresent(String.self, forKey: .task)");
      out.push("        tab = try? c.decodeIfPresent(String.self, forKey: .tab)");
      out.push("    }");
      out.push("}");
      out.push("");
      continue;
    }

    if (t.kind === "ok_union") {
      // Merge ok:true / ok:false branches into flattened Codable struct
      const merged = new Map();
      for (const v of t.variants) {
        for (const f of v.fields) {
          if (!merged.has(f.name)) {
            merged.set(f.name, {
              name: f.name,
              swiftType: f.swiftType,
              inAll: true,
              alwaysRequired: f.isRequired && !f.nullable,
            });
          } else {
            const cur = merged.get(f.name);
            cur.alwaysRequired = cur.alwaysRequired && f.isRequired && !f.nullable;
          }
        }
      }
      for (const [fName, info] of merged.entries()) {
        if (!t.variants.every(v => v.fields.some(f => f.name === fName))) {
          info.alwaysRequired = false;
        }
      }

      out.push(`public struct ${name}: Codable, Equatable, Sendable {`);
      for (const info of merged.values()) {
        const isBoolDefaultFalse = name === "TaskResultReport" && info.name === "truncated";
        const isArrayDefaultEmpty = name === "TaskResultReport" && ["items", "followUps", "shots"].includes(info.name);
        const opt = !info.alwaysRequired && !isBoolDefaultFalse && !isArrayDefaultEmpty;
        out.push(`    public let ${info.name}: ${info.swiftType}${opt ? "?" : ""}`);
      }
      out.push("");
      const params = [...merged.values()].map(info => {
        const isBoolDefaultFalse = name === "TaskResultReport" && info.name === "truncated";
        const isArrayDefaultEmpty = name === "TaskResultReport" && ["items", "followUps", "shots"].includes(info.name);
        const opt = !info.alwaysRequired && !isBoolDefaultFalse && !isArrayDefaultEmpty;
        const def = isBoolDefaultFalse ? " = false" : isArrayDefaultEmpty ? " = []" : opt ? " = nil" : "";
        return `${info.name}: ${info.swiftType}${opt ? "?" : ""}${def}`;
      });
      out.push(`    public init(${params.join(", ")}) {`);
      for (const info of merged.values()) {
        out.push(`        self.${info.name} = ${info.name}`);
      }
      out.push("    }");

      if (name === "TaskResultReport") {
        out.push("");
        out.push("    public init(from decoder: Decoder) throws {");
        out.push("        let c = try decoder.container(keyedBy: CodingKeys.self)");
        out.push("        ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? false");
        out.push("        title = try c.decodeIfPresent(String.self, forKey: .title)");
        out.push("        summary = try c.decodeIfPresent(String.self, forKey: .summary)");
        out.push("        document = try c.decodeIfPresent(String.self, forKey: .document)");
        out.push("        truncated = try c.decodeIfPresent(Bool.self, forKey: .truncated) ?? false");
        out.push("        items = try c.decodeIfPresent([TaskResultReportItem].self, forKey: .items) ?? []");
        out.push("        followUps = try c.decodeIfPresent([TaskResultReportFollowUp].self, forKey: .followUps) ?? []");
        out.push("        shots = try c.decodeIfPresent([TaskResultReportShot].self, forKey: .shots) ?? []");
        out.push("        problem = try c.decodeIfPresent(String.self, forKey: .problem)");
        out.push("    }");
      }

      out.push("}");
      out.push("");
      continue;
    }

    if (t.kind === "struct") {
      out.push(...renderSwiftStructBody(name, name, t.fields));
      out.push("");
    }
  }

  return out.join("\n") + "\n";
}

function checkOrWrite(filePath, expected, check) {
  if (check) {
    let actual = null;
    try {
      actual = readFileSync(filePath, "utf8");
    } catch {
      console.error(`OUT OF SYNC (missing): ${filePath}`);
      return false;
    }
    if (actual !== expected) {
      const actualLines = actual.split("\n");
      const expectedLines = expected.split("\n");
      let firstDiff = -1;
      for (let i = 0; i < Math.max(actualLines.length, expectedLines.length); i++) {
        if (actualLines[i] !== expectedLines[i]) {
          firstDiff = i + 1;
          break;
        }
      }
      console.error(`OUT OF SYNC: ${filePath} (first difference at line ${firstDiff})`);
      console.error(`  disk:     ${JSON.stringify(actualLines[firstDiff - 1] ?? "<EOF>")}`);
      console.error(`  expected: ${JSON.stringify(expectedLines[firstDiff - 1] ?? "<EOF>")}`);
      console.error("Run `node scripts/gen-client-models.mjs` to regenerate.");
      return false;
    }
    return true;
  }
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, expected, "utf8");
  return true;
}

async function main() {
  const { target, check } = parseArgs(process.argv.slice(2));
  const contract = await tsImport("../src/contracts/engine-api.ts", import.meta.url);
  const schemas = contract.engineJsonSchemas();
  const ir = collectModelIR(schemas);

  let ok = true;
  if (target === "all") {
    // Reading a report must not initialize the planner, which in turn initializes the store.
    const { LEAD_TOOL_INPUTS } = await tsImport("../src/contracts/lead-tools.ts", import.meta.url);
    const { GATEWAY_TOOL_INPUTS } = await tsImport("../src/contracts/gateway-tools.ts", import.meta.url);
    const names = Object.keys({ ...LEAD_TOOL_INPUTS, ...GATEWAY_TOOL_INPUTS }).sort();
    const sourceOf = name => Object.hasOwn(LEAD_TOOL_INPUTS, name) ? Object.hasOwn(GATEWAY_TOOL_INPUTS, name) ? "both" : "lead" : "gateway";
    const lines = [];
    for (let i = 0; i < names.length; i += 4) lines.push("  " + names.slice(i, i + 4).map(name => name + ": " + JSON.stringify(sourceOf(name)) + ",").join(" "));
    const source = [
      "// Generated by scripts/gen-client-models.mjs so registry lookups cannot create a store import cycle.",
      'import type { GatewayToolName } from "./gateway-tools.js";',
      'import type { LeadToolName } from "./lead-tools.js";',
      "", "export const TOOL_NAMES = {", ...lines,
      '} satisfies { [K in LeadToolName | GatewayToolName]: K extends LeadToolName ? K extends GatewayToolName ? "both" : "lead" : "gateway" };', "",
    ].join("\n");
    if (!checkOrWrite(resolve(ROOT, "src/contracts/tool-names.ts"), source, check)) ok = false;
  }
  if (target === "all" || target === "rust") {
    const rust = generateRust(contract, schemas, ir);
    if (!checkOrWrite(RUST_MODELS_PATH, rust.modelsRs, check)) ok = false;
    if (!checkOrWrite(RUST_DIGEST_PATH, rust.digestTxt, check)) ok = false;
  }
  if (target === "all" || target === "swift") {
    const swift = generateSwift(contract, schemas, ir);
    if (!checkOrWrite(SWIFT_MODELS_PATH, swift, check)) ok = false;
  }

  if (!ok) process.exit(1);
  if (check) {
    console.log(`gen-client-models: up-to-date (${target})`);
  } else {
    console.log(`gen-client-models: generated (${target})`);
  }
}

await main();
